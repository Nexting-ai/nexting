#include "portal.hpp"

#include <algorithm>
#include <deque>
#include <memory>
#include <stdexcept>
#include <unistd.h>

namespace nexting::linux_remote {
namespace {

constexpr char kBus[] = "org.freedesktop.portal.Desktop";
constexpr char kDesktop[] = "/org/freedesktop/portal/desktop";
constexpr char kRemoteDesktop[] = "org.freedesktop.portal.RemoteDesktop";
constexpr char kScreenCast[] = "org.freedesktop.portal.ScreenCast";
constexpr char kClipboard[] = "org.freedesktop.portal.Clipboard";
constexpr char kRequest[] = "org.freedesktop.portal.Request";
constexpr char kSession[] = "org.freedesktop.portal.Session";
constexpr unsigned kKeyboard = 1;
constexpr unsigned kPointer = 2;
constexpr unsigned kMonitor = 1;
constexpr unsigned kEmbeddedCursor = 2;
constexpr unsigned kCallTimeout = 5000;
constexpr unsigned kPendingInputLimit = 128;

using Variant = std::unique_ptr<GVariant, decltype(&g_variant_unref)>;
using Fds = std::unique_ptr<GUnixFDList, decltype(&g_object_unref)>;

Variant own(GVariant* value) { return Variant(value, g_variant_unref); }

std::string makeToken() {
  char* id = g_uuid_string_random();
  std::string token = "nx_" + std::string(id);
  g_free(id);
  std::replace(token.begin(), token.end(), '-', '_');
  return token;
}

GVariant* emptyOptions() {
  GVariantBuilder builder;
  g_variant_builder_init(&builder, G_VARIANT_TYPE_VARDICT);
  return g_variant_builder_end(&builder);
}

struct RequestState {
  GMainLoop* loop;
  GVariant* response = nullptr;
  bool expired = false;
};

void receiveResponse(GDBusConnection*, const gchar*, const gchar*, const gchar*, const gchar*,
                     GVariant* parameters, gpointer data) {
  auto& state = *static_cast<RequestState*>(data);
  if (!state.response) state.response = g_variant_ref(parameters);
  g_main_loop_quit(state.loop);
}

gboolean expireRequest(gpointer data) {
  auto& state = *static_cast<RequestState*>(data);
  state.expired = true;
  g_main_loop_quit(state.loop);
  return G_SOURCE_REMOVE;
}

void closePortalObject(GDBusConnection* connection, const char* path, const char* interface) {
  auto result = own(g_dbus_connection_call_sync(
      connection, kBus, path, interface, "Close", nullptr, G_VARIANT_TYPE_UNIT,
      G_DBUS_CALL_FLAGS_NONE, kCallTimeout, nullptr, nullptr));
}

}  // namespace

struct PortalSession::State {
  struct InputCall {
    const char* method;
    Variant parameters;
  };

  GDBusConnection* connection = nullptr;
  bool closed = false;
  bool inFlight = false;
  std::deque<InputCall> pending;
  std::function<void()> onFailure;
  std::function<void()> onInputIdle;

  void fail() {
    if (closed) return;
    closed = true;
    pending.clear();
    if (onFailure) onFailure();
  }
};

PortalSession::PortalSession()
    : connection_(g_bus_get_sync(G_BUS_TYPE_SESSION, nullptr, nullptr)), state_(std::make_shared<State>()) {
  if (!connection_) throw std::runtime_error("portal_session_bus_unavailable");
  state_->connection = connection_;
}

PortalSession::~PortalSession() {
  state_->closed = true;
  state_->onFailure = nullptr;
  state_->onInputIdle = nullptr;
  state_->pending.clear();
  if (closedSubscription_) g_dbus_connection_signal_unsubscribe(connection_, closedSubscription_);
  if (fd_ >= 0) close(fd_);
  if (!path_.empty()) closePortalObject(connection_, path_.c_str(), kSession);
  g_object_unref(connection_);
}

std::uint32_t PortalSession::property(const char* interface, const char* name) const {
  auto result = own(g_dbus_connection_call_sync(
      connection_, kBus, kDesktop, "org.freedesktop.DBus.Properties", "Get",
      g_variant_new("(ss)", interface, name), G_VARIANT_TYPE("(v)"),
      G_DBUS_CALL_FLAGS_NONE, kCallTimeout, nullptr, nullptr));
  if (!result) return 0;
  auto boxed = own(g_variant_get_child_value(result.get(), 0));
  auto value = own(g_variant_get_variant(boxed.get()));
  return g_variant_is_of_type(value.get(), G_VARIANT_TYPE_UINT32)
      ? g_variant_get_uint32(value.get()) : 0;
}

PortalCapabilities PortalSession::capabilities() const {
  const auto sources = property(kScreenCast, "AvailableSourceTypes");
  const auto devices = property(kRemoteDesktop, "AvailableDeviceTypes");
  return {(sources & kMonitor) != 0, (devices & kKeyboard) != 0, (devices & kPointer) != 0,
          property(kClipboard, "version") >= 1};
}

GVariant* PortalSession::request(const char* interface, const char* method, const char* token,
                                GVariant* parameters, unsigned timeoutMs) {
  std::string sender = g_dbus_connection_get_unique_name(connection_) + 1;
  std::replace(sender.begin(), sender.end(), '.', '_');
  const auto expected = "/org/freedesktop/portal/desktop/request/" + sender + "/" + token;
  RequestState state{g_main_loop_new(nullptr, false)};
  const auto subscription = g_dbus_connection_signal_subscribe(
      connection_, kBus, kRequest, "Response", expected.c_str(), nullptr,
      G_DBUS_SIGNAL_FLAGS_NONE, receiveResponse, &state, nullptr);
  auto handle = own(g_dbus_connection_call_sync(
      connection_, kBus, kDesktop, interface, method, parameters, G_VARIANT_TYPE("(o)"),
      G_DBUS_CALL_FLAGS_NONE, kCallTimeout, nullptr, nullptr));
  const char* path = nullptr;
  if (handle) g_variant_get(handle.get(), "(&o)", &path);
  const bool matches = path && expected == path;
  if (matches && !state.response) {
    const auto timer = g_timeout_add(timeoutMs, expireRequest, &state);
    g_main_loop_run(state.loop);
    if (!state.expired) g_source_remove(timer);
  }
  g_dbus_connection_signal_unsubscribe(connection_, subscription);
  g_main_loop_unref(state.loop);
  auto response = own(state.response);
  if (!matches || !response) {
    if (path) closePortalObject(connection_, path, kRequest);
    throw std::runtime_error(state.expired ? "portal_permission_timeout" : "portal_request_failed");
  }
  if (!g_variant_is_of_type(response.get(), G_VARIANT_TYPE("(ua{sv})"))) {
    throw std::runtime_error("portal_response_invalid");
  }
  unsigned status = 0;
  GVariant* data = nullptr;
  g_variant_get(response.get(), "(u@a{sv})", &status, &data);
  auto result = own(data);
  if (status != 0) throw std::runtime_error(status == 1 ? "portal_permission_cancelled" : "portal_permission_denied");
  return result.release();
}

PortalStream PortalSession::start(bool allowInput, bool requestClipboard) {
  if (!path_.empty()) throw std::runtime_error("portal_session_active");
  const auto available = capabilities();
  if (!available.monitor || (allowInput && (!available.keyboard || !available.pointer))) {
    throw std::runtime_error("portal_capability_unavailable");
  }
  const bool canRequestClipboard = requestClipboard && available.clipboard;
  const bool remoteDesktop = allowInput || canRequestClipboard;
  const auto* interface = remoteDesktop ? kRemoteDesktop : kScreenCast;
  const auto createToken = makeToken();
  const auto sessionToken = makeToken();
  GVariantBuilder options;
  g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
  g_variant_builder_add(&options, "{sv}", "handle_token", g_variant_new_string(createToken.c_str()));
  g_variant_builder_add(&options, "{sv}", "session_handle_token", g_variant_new_string(sessionToken.c_str()));
  auto created = own(request(interface, "CreateSession", createToken.c_str(),
                             g_variant_new("(@a{sv})", g_variant_builder_end(&options)), kCallTimeout));
  const char* sessionPath = nullptr;
  if ((!g_variant_lookup(created.get(), "session_handle", "&s", &sessionPath) &&
       !g_variant_lookup(created.get(), "session_handle", "&o", &sessionPath)) ||
      !g_variant_is_object_path(sessionPath)) {
    throw std::runtime_error("portal_session_invalid");
  }
  path_ = sessionPath;
  closedSubscription_ = g_dbus_connection_signal_subscribe(
      connection_, kBus, kSession, "Closed", path_.c_str(), nullptr, G_DBUS_SIGNAL_FLAGS_NONE,
      onClosed, state_.get(), nullptr);

  if (remoteDesktop) {
    const auto deviceToken = makeToken();
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    g_variant_builder_add(&options, "{sv}", "handle_token", g_variant_new_string(deviceToken.c_str()));
    g_variant_builder_add(&options, "{sv}", "types", g_variant_new_uint32(allowInput ? kKeyboard | kPointer : 0));
    auto devices = own(request(kRemoteDesktop, "SelectDevices", deviceToken.c_str(),
                               g_variant_new("(o@a{sv})", path_.c_str(), g_variant_builder_end(&options)), kCallTimeout));
  }

  const auto sourceToken = makeToken();
  g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
  g_variant_builder_add(&options, "{sv}", "handle_token", g_variant_new_string(sourceToken.c_str()));
  g_variant_builder_add(&options, "{sv}", "types", g_variant_new_uint32(kMonitor));
  g_variant_builder_add(&options, "{sv}", "multiple", g_variant_new_boolean(false));
  if (property(kScreenCast, "AvailableCursorModes") & kEmbeddedCursor) {
    g_variant_builder_add(&options, "{sv}", "cursor_mode", g_variant_new_uint32(kEmbeddedCursor));
  }
  auto sources = own(request(kScreenCast, "SelectSources", sourceToken.c_str(),
                             g_variant_new("(o@a{sv})", path_.c_str(), g_variant_builder_end(&options)), kCallTimeout));
  bool clipboardRequested = false;
  if (canRequestClipboard) {
    auto result = own(g_dbus_connection_call_sync(
        connection_, kBus, kDesktop, kClipboard, "RequestClipboard",
        g_variant_new("(o@a{sv})", path_.c_str(), emptyOptions()), G_VARIANT_TYPE_UNIT,
        G_DBUS_CALL_FLAGS_NONE, kCallTimeout, nullptr, nullptr));
    clipboardRequested = result != nullptr;
  }

  const auto startToken = makeToken();
  g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
  g_variant_builder_add(&options, "{sv}", "handle_token", g_variant_new_string(startToken.c_str()));
  auto started = own(request(interface, "Start", startToken.c_str(),
                             g_variant_new("(os@a{sv})", path_.c_str(), "", g_variant_builder_end(&options)), 60'000));
  if (allowInput) {
    unsigned granted = 0;
    if (!g_variant_lookup(started.get(), "devices", "u", &granted) ||
        (granted & (kPointer | kKeyboard)) != (kPointer | kKeyboard)) {
      throw std::runtime_error("portal_input_not_granted");
    }
    inputGranted_ = true;
  }
  if (clipboardRequested) {
    gboolean granted = false;
    clipboardGranted_ = g_variant_lookup(started.get(), "clipboard_enabled", "b", &granted) && granted;
  }
  auto streams = own(g_variant_lookup_value(started.get(), "streams", G_VARIANT_TYPE("a(ua{sv})")));
  if (!streams || g_variant_n_children(streams.get()) != 1) throw std::runtime_error("portal_stream_unavailable");
  auto row = own(g_variant_get_child_value(streams.get(), 0));
  PortalStream stream;
  GVariant* properties = nullptr;
  g_variant_get(row.get(), "(u@a{sv})", &stream.node, &properties);
  auto streamProperties = own(properties);
  if (!g_variant_lookup(streamProperties.get(), "logical_size", "(ii)", &stream.width, &stream.height)) {
    g_variant_lookup(streamProperties.get(), "size", "(ii)", &stream.width, &stream.height);
  }

  GUnixFDList* fdList = nullptr;
  auto response = own(g_dbus_connection_call_with_unix_fd_list_sync(
      connection_, kBus, kDesktop, kScreenCast, "OpenPipeWireRemote",
      g_variant_new("(o@a{sv})", path_.c_str(), emptyOptions()), G_VARIANT_TYPE("(h)"),
      G_DBUS_CALL_FLAGS_NONE, kCallTimeout, nullptr, &fdList, nullptr, nullptr));
  Fds fds(fdList, g_object_unref);
  if (!response || !fds) throw std::runtime_error("portal_pipewire_unavailable");
  int fdIndex = -1;
  g_variant_get(response.get(), "(h)", &fdIndex);
  if (fdIndex < 0 || fdIndex >= g_unix_fd_list_get_length(fds.get())) {
    throw std::runtime_error("portal_pipewire_invalid");
  }
  fd_ = g_unix_fd_list_get(fds.get(), fdIndex, nullptr);
  if (fd_ < 0) throw std::runtime_error("portal_pipewire_invalid");
  stream.fd = fd_;
  if (state_->closed) throw std::runtime_error("portal_session_closed");
  return stream;
}

void PortalSession::onFailure(std::function<void()> callback) {
  state_->onFailure = std::move(callback);
}

void PortalSession::onInputIdle(std::function<void()> callback) {
  state_->onInputIdle = std::move(callback);
}

bool PortalSession::inputIdle() const {
  return !state_->inFlight && state_->pending.empty();
}

void PortalSession::clearQueuedInput() {
  state_->pending.clear();
}

void PortalSession::onClosed(GDBusConnection*, const gchar*, const gchar*, const gchar*, const gchar*,
                             GVariant*, gpointer data) {
  static_cast<State*>(data)->fail();
}

bool PortalSession::availableForInput() const {
  return inputGranted_ && !state_->closed && !g_dbus_connection_is_closed(connection_);
}

bool PortalSession::notify(const char* method, GVariant* parameters) {
  auto payload = own(g_variant_ref_sink(parameters));
  if (!availableForInput()) return false;
  if (state_->pending.size() + state_->inFlight >= kPendingInputLimit) {
    state_->fail();
    return false;
  }
  state_->pending.push_back({method, std::move(payload)});
  notifyNext(state_);
  return true;
}

void PortalSession::notifyNext(const std::shared_ptr<State>& state) {
  if (state->closed || state->inFlight || state->pending.empty()) return;
  state->inFlight = true;
  auto next = std::move(state->pending.front());
  state->pending.pop_front();
  // Submit one call at a time to preserve pointer placement and modifier order.
  // Its completion retains state independently of a revoked session.
  auto* owner = new std::shared_ptr<State>(state);
  g_dbus_connection_call(state->connection, kBus, kDesktop, kRemoteDesktop, next.method, next.parameters.get(),
                         G_VARIANT_TYPE_UNIT, G_DBUS_CALL_FLAGS_NONE, 1500,
                         nullptr, onNotifyResult, owner);
}

void PortalSession::onNotifyResult(GObject* connection, GAsyncResult* result, gpointer data) {
  std::unique_ptr<std::shared_ptr<State>> owner(static_cast<std::shared_ptr<State>*>(data));
  auto& state = **owner;
  state.inFlight = false;
  auto response = own(g_dbus_connection_call_finish(G_DBUS_CONNECTION(connection), result, nullptr));
  if (!response) state.fail();
  if (state.closed) return;
  if (!state.pending.empty()) notifyNext(*owner);
  else if (state.onInputIdle) state.onInputIdle();
}

bool PortalSession::moveAbsolute(std::uint32_t node, double x, double y) {
  return notify("NotifyPointerMotionAbsolute",
                g_variant_new("(o@a{sv}udd)", path_.c_str(), emptyOptions(), node, x, y));
}

bool PortalSession::button(int code, bool down) {
  return notify("NotifyPointerButton", g_variant_new("(o@a{sv}iu)", path_.c_str(), emptyOptions(), code, unsigned(down)));
}

bool PortalSession::scroll(double x, double y) {
  // Never set finish=true on a non-zero delta event: Mutter maps finish=true to
  // CLUTTER_SCROLL_FINISHED (wl_pointer.axis_stop), dropping (x, y) to (0, 0).
  return notify("NotifyPointerAxis", g_variant_new("(o@a{sv}dd)", path_.c_str(), emptyOptions(), x, y));
}

bool PortalSession::key(int code, bool down) {
  return notify("NotifyKeyboardKeycode", g_variant_new("(o@a{sv}iu)", path_.c_str(), emptyOptions(), code, unsigned(down)));
}

bool PortalSession::keysym(int code, bool down) {
  return notify("NotifyKeyboardKeysym", g_variant_new("(o@a{sv}iu)", path_.c_str(), emptyOptions(), code, unsigned(down)));
}

}  // namespace nexting::linux_remote
