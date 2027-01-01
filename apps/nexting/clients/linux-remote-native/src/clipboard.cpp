#include "clipboard.hpp"

#include <gio/gunixfdlist.h>

#include <array>
#include <cerrno>
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>

namespace nexting::linux_remote {
namespace {

namespace wire = nexting::clipboard;
constexpr char kService[] = "org.freedesktop.portal.Desktop";
constexpr char kObject[] = "/org/freedesktop/portal/desktop";
constexpr char kInterface[] = "org.freedesktop.portal.Clipboard";
constexpr char kText[] = "text/plain;charset=utf-8";
constexpr char kPlain[] = "text/plain";
constexpr char kUtf8[] = "UTF8_STRING";
constexpr char kImage[] = "image/png";
constexpr auto kFdDeadlineUs = 2 * G_TIME_SPAN_SECOND;

int64_t nowMs() { return g_get_monotonic_time() / 1000; }

std::string_view uniformType(std::string_view mime) {
  if (mime == kText || mime == kPlain || mime == kUtf8) return wire::kTextType;
  if (mime == kImage) return wire::kPngType;
  return {};
}

bool acceptedContent(std::string_view type, const wire::Bytes& bytes) {
  if (bytes.empty()) return false;
  if (type == wire::kTextType) return g_utf8_validate(
      reinterpret_cast<const char*>(bytes.data()), bytes.size(), nullptr);
  constexpr std::array<uint8_t, 8> png{137, 80, 78, 71, 13, 10, 26, 10};
  return type == wire::kPngType && bytes.size() > png.size() &&
      std::equal(png.begin(), png.end(), bytes.begin());
}

struct Fd {
  int number = -1;
  ~Fd() { if (number >= 0) close(number); }
  void finish() { if (number >= 0) close(number); number = -1; }
};

bool nonblock(int fd) {
  const auto flags = fcntl(fd, F_GETFL);
  return flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

bool ready(int fd, short events, gint64 deadline, GCancellable* cancel) {
  while (g_get_monotonic_time() < deadline && !g_cancellable_is_cancelled(cancel)) {
    pollfd check{fd, events, 0};
    const auto polled = poll(&check, 1, 40);
    if (polled > 0) return (check.revents & (events | POLLHUP)) != 0;
    if (polled < 0 && errno != EINTR) return false;
  }
  return false;
}

}  // namespace

struct ClipboardHost::State : std::enable_shared_from_this<ClipboardHost::State> {
  enum class Kind { Read, Select, Write };
  struct Job {
    std::shared_ptr<State> owner;
    Kind kind;
    std::string mime;
    std::string changeId;
    std::shared_ptr<wire::Content> content;
    guint serial = 0;
    uint64_t revision = 0;
    bool ok = false;
    bool tooLarge = false;
  };

  GDBusConnection* connection;
  std::string path;
  Changed changed;
  wire::Session protocol{wire::Session::Role::Host, true};
  GCancellable* lifetime = g_cancellable_new();
  guint ownerSignal = 0, transferSignal = 0;
  uint64_t revision = 0;
  std::shared_ptr<wire::Content> owned;
  std::string pendingMime;
  bool alive = true, reading = false, selecting = false, writing = false;

  State(GDBusConnection* bus, std::string session, Changed callback)
      : connection(G_DBUS_CONNECTION(g_object_ref(bus))), path(std::move(session)),
        changed(std::move(callback)) { protocol.Start(); }
  ~State() { g_object_unref(lifetime); g_object_unref(connection); }

  void stop() {
    alive = false;
    changed = nullptr;
    protocol.Close();
    g_cancellable_cancel(lifetime);
    if (ownerSignal) g_dbus_connection_signal_unsubscribe(connection, ownerSignal);
    if (transferSignal) g_dbus_connection_signal_unsubscribe(connection, transferSignal);
    owned.reset();
    pendingMime.clear();
  }

  void watch() {
    if (ownerSignal || !protocol.Available()) return;
    // No startup baseline read. Watch only fresh owner-change notifications
    // after both peers have opted in.
    ownerSignal = g_dbus_connection_signal_subscribe(connection, kService, kInterface,
        "SelectionOwnerChanged", kObject, nullptr, G_DBUS_SIGNAL_FLAGS_NONE, onOwner, this, nullptr);
    transferSignal = g_dbus_connection_signal_subscribe(connection, kService, kInterface,
        "SelectionTransfer", kObject, nullptr, G_DBUS_SIGNAL_FLAGS_NONE, onTransfer, this, nullptr);
  }

  static void onOwner(GDBusConnection*, const gchar*, const gchar*, const gchar*, const gchar*,
                      GVariant* parameters, gpointer data) {
    auto& self = *static_cast<State*>(data);
    if (!self.alive || !g_variant_is_of_type(parameters, G_VARIANT_TYPE("(oa{sv})"))) return;
    const char* session = nullptr;
    GVariant* raw = nullptr;
    g_variant_get(parameters, "(&o@a{sv})", &session, &raw);
    std::unique_ptr<GVariant, decltype(&g_variant_unref)> properties(raw, g_variant_unref);
    if (session != self.path) return;
    ++self.revision;
    self.pendingMime.clear();
    gboolean ours = false;
    if (g_variant_lookup(properties.get(), "session_is_owner", "b", &ours) && ours) return;
    if (!self.selecting) self.owned.reset();
    if (!self.protocol.Available()) return;
    std::unique_ptr<GVariant, decltype(&g_variant_unref)> mimes(
        g_variant_lookup_value(properties.get(), "mime_types", G_VARIANT_TYPE("as")), g_variant_unref);
    if (!mimes || g_variant_n_children(mimes.get()) > 64) return;
    GVariantIter iterator;
    g_variant_iter_init(&iterator, mimes.get());
    const char* mime = nullptr;
    bool png = false, text = false, plain = false, utf8 = false;
    while (g_variant_iter_next(&iterator, "&s", &mime)) {
      if (g_ascii_strcasecmp(mime, "x-kde-passwordManagerHint") == 0 ||
          g_ascii_strcasecmp(mime, "application/x-kde-passwordmanagerhint") == 0) return;
      text |= std::string_view(mime) == kText;
      plain |= std::string_view(mime) == kPlain;
      utf8 |= std::string_view(mime) == kUtf8;
      png |= std::string_view(mime) == kImage;
    }
    self.pendingMime = text ? kText : utf8 ? kUtf8 : plain ? kPlain : png ? kImage : "";
    self.readPending();
  }

  void readPending() {
    if (!alive || reading || pendingMime.empty() || !protocol.Available()) return;
    reading = true;
    auto job = std::make_unique<Job>(Job{shared_from_this(), Kind::Read, std::move(pendingMime), {}, nullptr, 0, revision});
    pendingMime.clear();
    launch(std::move(job));
  }

  static void onTransfer(GDBusConnection*, const gchar*, const gchar*, const gchar*, const gchar*,
                         GVariant* parameters, gpointer data) {
    auto& self = *static_cast<State*>(data);
    if (!self.alive || !g_variant_is_of_type(parameters, G_VARIANT_TYPE("(osu)"))) return;
    const char* session = nullptr;
    const char* mime = nullptr;
    guint serial = 0;
    g_variant_get(parameters, "(&o&su)", &session, &mime, &serial);
    if (session != self.path) return;
    const auto content = self.owned;
    if (!self.protocol.Available() || !content || self.selecting || self.writing || uniformType(mime) != content->type) {
      g_dbus_connection_call(self.connection, kService, kObject, kInterface, "SelectionWriteDone",
          g_variant_new("(oub)", self.path.c_str(), serial, false), nullptr, G_DBUS_CALL_FLAGS_NONE,
          1000, nullptr, nullptr, nullptr);
      return;
    }
    self.writing = true;
    self.launch(std::make_unique<Job>(Job{self.shared_from_this(), Kind::Write, mime, {}, content, serial, self.revision}));
  }

  void apply(wire::ApplyRequest item) {
    const auto length = item.content.data.size();
    if (selecting || !protocol.Available() || !acceptedContent(item.content.type, item.content.data)) {
      protocol.ApplyFinished(item.changeId, length, false, selecting ? "superseded" : "write_failed");
      return;
    }
    selecting = true;
    launch(std::make_unique<Job>(Job{shared_from_this(), Kind::Select, {}, std::move(item.changeId),
        std::make_shared<wire::Content>(std::move(item.content)), 0, revision}));
  }

  void launch(std::unique_ptr<Job> pending) {
    auto* task = g_task_new(nullptr, lifetime, completed, nullptr);
    g_task_set_task_data(task, pending.release(), [](gpointer data) { delete static_cast<Job*>(data); });
    g_task_set_check_cancellable(task, false);
    g_task_run_in_thread(task, runJob);
    g_object_unref(task);
  }

  static void completed(GObject*, GAsyncResult* result, gpointer) {
    auto& job = *static_cast<Job*>(g_task_get_task_data(G_TASK(result)));
    auto& self = *job.owner;
    if (!self.alive) return;
    if (job.kind == Kind::Read) {
      self.reading = false;
      if (self.revision == job.revision && self.protocol.Available()) {
        if (job.ok) self.protocol.LocalChanged(std::move(*job.content), nowMs());
        else if (job.tooLarge) {
          const auto type = std::string(uniformType(job.mime));
          self.protocol.LocalSkipped(type, *wire::Limit(type) + 1, std::nullopt);
        }
      }
      self.readPending();
    } else if (job.kind == Kind::Select) {
      self.selecting = false;
      const bool accepted = job.ok && self.protocol.Available();
      if (accepted) self.owned = job.content;
      self.protocol.ApplyFinished(job.changeId, job.content->data.size(), accepted);
    } else {
      self.writing = false;
    }
    if (self.changed) self.changed();
  }

  static void runJob(GTask* task, gpointer, gpointer data, GCancellable* cancel) {
    auto& job = *static_cast<Job*>(data);
    try {
      if (job.kind == Kind::Read) readSelection(job, cancel);
      else if (job.kind == Kind::Select) setSelection(job, cancel);
      else writeSelection(job, cancel);
    } catch (const std::exception&) {
      job.ok = false;
    }
    g_task_return_boolean(task, job.ok);
  }

  static int requestFd(Job& job, const char* method, GVariant* args, GCancellable* cancel) {
    GUnixFDList* raw = nullptr;
    auto* bus = job.owner->connection;
    std::unique_ptr<GVariant, decltype(&g_variant_unref)> response(g_dbus_connection_call_with_unix_fd_list_sync(
        bus, kService, kObject, kInterface, method, args, G_VARIANT_TYPE("(h)"), G_DBUS_CALL_FLAGS_NONE,
        1000, nullptr, &raw, cancel, nullptr), g_variant_unref);
    std::unique_ptr<GUnixFDList, decltype(&g_object_unref)> list(raw, g_object_unref);
    if (!response || !list) return -1;
    int index = -1;
    g_variant_get(response.get(), "(h)", &index);
    return index >= 0 && index < g_unix_fd_list_get_length(list.get()) ? g_unix_fd_list_get(list.get(), index, nullptr) : -1;
  }

  static void readSelection(Job& job, GCancellable* cancel) {
    Fd fd{requestFd(job, "SelectionRead", g_variant_new("(os)", job.owner->path.c_str(), job.mime.c_str()), cancel)};
    if (fd.number < 0 || !nonblock(fd.number)) return;
    const auto type = uniformType(job.mime);
    const size_t limit = *wire::Limit(type);
    const auto deadline = g_get_monotonic_time() + kFdDeadlineUs;
    std::array<uint8_t, 16384> chunk;
    wire::Bytes bytes;
    while (ready(fd.number, POLLIN, deadline, cancel)) {
      const auto count = read(fd.number, chunk.data(), chunk.size());
      if (count < 0 && (errno == EINTR || errno == EAGAIN)) continue;
      if (count < 0) return;
      if (count == 0) {
        if (acceptedContent(type, bytes)) {
          job.content = std::make_shared<wire::Content>(wire::Content::Make(std::string(type), std::move(bytes)));
          job.ok = true;
        }
        return;
      }
      if (bytes.size() + count > limit) { job.tooLarge = true; return; }
      bytes.insert(bytes.end(), chunk.begin(), chunk.begin() + count);
    }
  }

  static void setSelection(Job& job, GCancellable* cancel) {
    GVariantBuilder options;
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    const char* text[] = {kText, kPlain, kUtf8, nullptr};
    const char* image[] = {kImage, nullptr};
    g_variant_builder_add(&options, "{sv}", "mime_types",
        g_variant_new_strv(job.content->type == wire::kTextType ? text : image, -1));
    std::unique_ptr<GVariant, decltype(&g_variant_unref)> response(g_dbus_connection_call_sync(
        job.owner->connection, kService, kObject, kInterface, "SetSelection",
        g_variant_new("(o@a{sv})", job.owner->path.c_str(), g_variant_builder_end(&options)), G_VARIANT_TYPE_UNIT,
        G_DBUS_CALL_FLAGS_NONE, 1000, cancel, nullptr), g_variant_unref);
    job.ok = response != nullptr;
  }

  static void writeSelection(Job& job, GCancellable* cancel) {
    Fd fd{requestFd(job, "SelectionWrite", g_variant_new("(ou)", job.owner->path.c_str(), job.serial), cancel)};
    const auto& bytes = job.content->data;
    size_t offset = 0;
    const auto deadline = g_get_monotonic_time() + kFdDeadlineUs;
    if (fd.number >= 0 && nonblock(fd.number)) {
      while (offset < bytes.size() && ready(fd.number, POLLOUT, deadline, cancel)) {
        const auto count = write(fd.number, bytes.data() + offset, bytes.size() - offset);
        if (count < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (count <= 0) break;
        offset += count;
      }
    }
    job.ok = offset == bytes.size() && !g_cancellable_is_cancelled(cancel);
    fd.finish();
    g_dbus_connection_call(job.owner->connection, kService, kObject, kInterface, "SelectionWriteDone",
        g_variant_new("(oub)", job.owner->path.c_str(), job.serial, job.ok), nullptr, G_DBUS_CALL_FLAGS_NONE,
        1000, nullptr, nullptr, nullptr);
  }
};

ClipboardHost::ClipboardHost(GDBusConnection* bus, std::string session, Changed changed)
    : state_(std::make_shared<State>(bus, std::move(session), std::move(changed))) {}
ClipboardHost::~ClipboardHost() { state_->stop(); }

void ClipboardHost::receive(std::string_view frame) {
  const auto decoded = wire::Decode(frame);
  if (!decoded || (!state_->protocol.Available() && decoded->kind != wire::FrameKind::Hello)) return;
  if (auto request = state_->protocol.Receive(frame)) state_->apply(std::move(*request));
  if (!state_->protocol.Available()) {
    ++state_->revision;
    state_->pendingMime.clear();
    state_->owned.reset();
  }
  state_->watch();
}

bool ClipboardHost::hasOutgoing() const { return state_->protocol.HasOutgoing(); }
std::optional<std::string> ClipboardHost::nextFrame() { return state_->protocol.NextFrame(nowMs()); }
void ClipboardHost::tick() { state_->protocol.Tick(nowMs()); }
const char* ClipboardHost::state() const { return state_->protocol.State(); }
const wire::Counters& ClipboardHost::counters() const { return state_->protocol.counters(); }

}  // namespace nexting::linux_remote
