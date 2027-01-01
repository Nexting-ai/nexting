#include "terminal_auth.hpp"
#include "json.hpp"

#include <gio/gio.h>

#include <algorithm>
#include <array>
#include <cerrno>
#include <charconv>
#include <csignal>
#include <cstring>
#include <filesystem>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#include <utility>

namespace nexting::linux_remote {
namespace {

constexpr size_t kSecretLimit = 512;
constexpr const char* kPrompt = "/usr/bin/zenity";

void ownThroughExec(gpointer data) {
  const auto owner = static_cast<pid_t>(reinterpret_cast<intptr_t>(data));
  if (getppid() != owner || prctl(PR_SET_PDEATHSIG, SIGKILL) != 0 || getppid() != owner) _exit(125);
}

using Process = std::unique_ptr<GSubprocess, decltype(&g_object_unref)>;

Process launch(const char* const* args, GSubprocessFlags flags, int ownedStdin = -1) {
  std::unique_ptr<GSubprocessLauncher, decltype(&g_object_unref)> launcher(
      g_subprocess_launcher_new(flags), g_object_unref);
  g_subprocess_launcher_set_child_setup(launcher.get(), ownThroughExec,
      reinterpret_cast<gpointer>(static_cast<intptr_t>(getpid())), nullptr);
  if (ownedStdin >= 0) g_subprocess_launcher_take_fd(launcher.get(), ownedStdin, STDIN_FILENO);
  return Process(g_subprocess_launcher_spawnv(launcher.get(), args, nullptr), g_object_unref);
}

std::string helperPath(std::string_view name) {
  std::error_code error;
  const auto own = std::filesystem::canonical("/proc/self/exe", error);
  if (error || own.parent_path().filename() != "binaries") return {};
  const auto file = own.parent_path().parent_path() / "terminal-host" / "native" / "linux" / "bin" / name;
  if (!std::filesystem::is_regular_file(file, error) || error || access(file.c_str(), X_OK) != 0) return {};
  return file.string();
}

std::uint64_t monotonicNowNs() {
  timespec ts{};
  if (clock_gettime(CLOCK_MONOTONIC, &ts) == 0 && ts.tv_sec >= 0 && ts.tv_nsec >= 0) {
    return static_cast<std::uint64_t>(ts.tv_sec) * 1000000000ULL + static_cast<std::uint64_t>(ts.tv_nsec);
  }
  return static_cast<std::uint64_t>(g_get_monotonic_time()) * 1000ULL;
}

std::uint64_t number(const nlohmann::json& row, const char* key) {
  const auto& text = row.at(key).get_ref<const std::string&>();
  std::uint64_t value = 0;
  const auto end = text.data() + text.size();
  const auto parsed = std::from_chars(text.data(), end, value);
  return parsed.ec == std::errc{} && parsed.ptr == end ? value : 0;
}

}  // namespace

struct TerminalAuth::State : std::enable_shared_from_this<TerminalAuth::State> {
  struct ActivePrompt {
    std::shared_ptr<State> owner;
    PromptResult result;
    std::uint64_t generation;
    std::array<char, kSecretLimit + 2> buffer{};
    size_t size = 0;

    ~ActivePrompt() { explicit_bzero(buffer.data(), buffer.size()); }
  };

  struct ActiveVerification {
    std::shared_ptr<State> owner;
    VerifyResult result;
    std::uint64_t generation;
    std::uint64_t epoch;
  };

  Process observer{nullptr, g_object_unref};
  Process active{nullptr, g_object_unref};
  std::array<char, 2048> observationRead{};
  std::string observationLine;
  std::string verifier;
  std::string expectedOwner = "uid:" + std::to_string(getuid());
  std::string session, lock;
  std::uint64_t revision = 0, stampNs = 0, epoch = 0, generation = 0;
  bool known = false, ended = false;
  gint64 nextVerify = 0;
  VerifyResult waitingForFreshResult;
  std::uint64_t verificationEpoch = 0, verificationFinishedAt = 0;
  guint verificationTimer = 0;

  void invalidate() {
    known = false;
    ++epoch;
  }

  void startObserver() {
    verifier = helperPath("terminal-password");
    const auto path = helperPath("terminal-observer");
    if (path.empty() || verifier.empty()) return;
    const char* args[] = {path.c_str(), nullptr};
    observer = launch(args, static_cast<GSubprocessFlags>(G_SUBPROCESS_FLAGS_STDIN_PIPE |
        G_SUBPROCESS_FLAGS_STDOUT_PIPE | G_SUBPROCESS_FLAGS_STDERR_SILENCE));
    if (!observer) return;
    readObserver();
  }

  void readObserver() {
    auto* keepAlive = new std::shared_ptr<State>(shared_from_this());
    auto* stream = g_subprocess_get_stdout_pipe(observer.get());
    g_input_stream_read_async(stream, observationRead.data(), observationRead.size(),
                              G_PRIORITY_DEFAULT, nullptr, observeChunk, keepAlive);
  }

  static void observeChunk(GObject* object, GAsyncResult* response, gpointer data) {
    std::unique_ptr<std::shared_ptr<State>> keepAlive(static_cast<std::shared_ptr<State>*>(data));
    auto& self = **keepAlive;
    const auto size = g_input_stream_read_finish(G_INPUT_STREAM(object), response, nullptr);
    if (self.ended) return;
    if (size <= 0 || !self.consumeObservation(std::string_view(self.observationRead.data(), size))) {
      self.invalidate();
      if (self.observer) g_subprocess_force_exit(self.observer.get());
      return;
    }
    self.readObserver();
  }

  bool consumeObservation(std::string_view chunk) {
    while (!chunk.empty()) {
      const auto end = chunk.find('\n');
      const auto append = chunk.substr(0, end);
      if (observationLine.size() + append.size() > observationRead.size()) return false;
      observationLine.append(append);
      if (end == std::string_view::npos) break;
      if (!acceptObservation(observationLine)) return false;
      observationLine.clear();
      finishWithFreshObservation();
      chunk.remove_prefix(end + 1);
    }
    return true;
  }

  bool acceptObservation(std::string_view text) {
    if (text.empty() || text.size() > 2048) return false;
    try {
      const auto row = nlohmann::json::parse(text);
      const auto sequence = number(row, "revision");
      const auto stamp = number(row, "observedMonotonicNs");
      if (row.at("type") != "osObservation" || row.at("osOwner") != expectedOwner ||
          sequence <= revision || stamp <= stampNs) return false;
      const auto nextSession = row.at("osSession").get<std::string>();
      const auto nextLock = row.at("lock").get<std::string>();
      const auto now = monotonicNowNs();
      const bool nextKnown = row.at("available") == true && stamp <= now && now - stamp < 1000000000 &&
          (nextLock == "unlocked" || nextLock == "locked") && !nextSession.empty() &&
          nextSession != "unknown-0";
      if (row.at("transition").get<bool>() || known != nextKnown || session != nextSession || lock != nextLock) {
        ++epoch;
      }
      known = nextKnown;
      session = nextSession;
      lock = nextLock;
      revision = sequence;
      stampNs = stamp;
      return true;
    } catch (const std::exception&) {
      return false;
    }
  }

  std::optional<std::uint64_t> observation() const {
    const auto now = monotonicNowNs();
    if (!known || stampNs > now || now - stampNs >= 1000000000) return std::nullopt;
    return epoch;
  }

  void cancel() {
    ++generation;
    waitingForFreshResult = nullptr;
    if (verificationTimer) g_source_remove(std::exchange(verificationTimer, 0u));
    if (active) {
      g_subprocess_force_exit(active.get());
      active.reset();
    }
  }

  static void readPrompt(ActivePrompt* prompt) {
    auto* stream = g_subprocess_get_stdout_pipe(prompt->owner->active.get());
    g_input_stream_read_async(stream, prompt->buffer.data() + prompt->size,
        prompt->buffer.size() - prompt->size, G_PRIORITY_DEFAULT, nullptr, promptChunk, prompt);
  }

  static void promptChunk(GObject* object, GAsyncResult* response, gpointer data) {
    std::unique_ptr<ActivePrompt> prompt(static_cast<ActivePrompt*>(data));
    const auto length = g_input_stream_read_finish(G_INPUT_STREAM(object), response, nullptr);
    auto& self = *prompt->owner;
    if (self.ended || self.generation != prompt->generation) return;
    if (length < 0 || prompt->size + length >= prompt->buffer.size()) {
      self.cancel();
      prompt->result({});
      return;
    }
    if (length > 0) {
      prompt->size += length;
      readPrompt(prompt.release());
      return;
    }
    g_subprocess_wait_async(self.active.get(), nullptr, promptEnded, prompt.release());
  }

  static void promptEnded(GObject* object, GAsyncResult* response, gpointer data) {
    std::unique_ptr<ActivePrompt> prompt(static_cast<ActivePrompt*>(data));
    auto* child = G_SUBPROCESS(object);
    const bool accepted = g_subprocess_wait_finish(child, response, nullptr) && g_subprocess_get_successful(child);
    auto& self = *prompt->owner;
    if (self.ended || self.generation != prompt->generation) return;
    self.active.reset();
    if (!accepted || prompt->size == 0 || prompt->buffer[prompt->size - 1] != '\n') {
      prompt->result({});
      return;
    }
    const std::string_view secret(prompt->buffer.data(), prompt->size - 1);
    prompt->result(validSecret(secret) ? secret : std::string_view{});
  }

  static bool validSecret(std::string_view secret) {
    return !secret.empty() && secret.size() <= kSecretLimit && secret.find('\0') == std::string_view::npos &&
        g_utf8_validate(secret.data(), secret.size(), nullptr);
  }

  void finishWithFreshObservation() {
    if (!waitingForFreshResult || stampNs <= verificationFinishedAt) return;
    if (verificationTimer) g_source_remove(std::exchange(verificationTimer, 0u));
    auto callback = std::exchange(waitingForFreshResult, VerifyResult{});
    callback(observation() == verificationEpoch ? "success" : "invalid");
  }

  static gboolean verificationTimedOut(gpointer data) {
    auto& self = *static_cast<State*>(data);
    self.verificationTimer = 0;
    auto callback = std::exchange(self.waitingForFreshResult, VerifyResult{});
    if (callback) callback("unsupported");
    return G_SOURCE_REMOVE;
  }

  static void verificationEnded(GObject* object, GAsyncResult* response, gpointer data) {
    std::unique_ptr<ActiveVerification> verification(static_cast<ActiveVerification*>(data));
    auto* child = G_SUBPROCESS(object);
    const bool done = g_subprocess_wait_finish(child, response, nullptr);
    auto& self = *verification->owner;
    if (self.ended || self.generation != verification->generation) return;
    self.active.reset();
    const int code = done && g_subprocess_get_if_exited(child) ? g_subprocess_get_exit_status(child) : 2;
    if (code != 0 || self.observation() != verification->epoch) {
      verification->result(code == 2 ? "unsupported" : "invalid");
      return;
    }
    // Require an observation sampled after PAM returned. The persistent
    // observer records lock/relock transitions even when the end state matches.
    self.verificationFinishedAt = monotonicNowNs();
    self.verificationEpoch = verification->epoch;
    self.waitingForFreshResult = std::move(verification->result);
    self.verificationTimer = g_timeout_add(1000, verificationTimedOut, &self);
  }
};

TerminalAuthCapabilities terminalAuthCapabilities() {
  if (getuid() == 0 || getuid() != geteuid() || getgid() != getegid()) return {false, false};
  std::error_code error;
  const bool hasHost = !helperPath("terminal-observer").empty() && !helperPath("terminal-password").empty();
  const bool hasController = std::filesystem::is_regular_file(kPrompt, error) && !error && access(kPrompt, X_OK) == 0;
  return {hasHost, hasController};
}

TerminalAuth::TerminalAuth(bool host) : state_(std::make_shared<State>()) {
  if (host) state_->startObserver();
}

TerminalAuth::~TerminalAuth() {
  state_->ended = true;
  state_->cancel();
  if (state_->observer) g_subprocess_force_exit(state_->observer.get());
}

std::optional<std::uint64_t> TerminalAuth::observation() const { return state_->observation(); }
void TerminalAuth::cancel() { state_->cancel(); }

bool TerminalAuth::prompt(PromptResult result) {
  if (state_->active || access(kPrompt, X_OK) != 0) return false;
  const char* args[] = {kPrompt, "--password", "--title=Nexting – Verify target account", "--timeout=60", nullptr};
  state_->active = launch(args, static_cast<GSubprocessFlags>(G_SUBPROCESS_FLAGS_STDOUT_PIPE | G_SUBPROCESS_FLAGS_STDERR_SILENCE));
  if (!state_->active) return false;
  auto* prompt = new State::ActivePrompt{state_, std::move(result), ++state_->generation};
  State::readPrompt(prompt);
  return true;
}

bool TerminalAuth::verify(std::string_view secret, VerifyResult result) {
  const auto epoch = state_->observation();
  if (state_->active || state_->waitingForFreshResult || state_->verifier.empty() || !epoch ||
      !State::validSecret(secret) || g_get_monotonic_time() < state_->nextVerify) return false;
  int sockets[2];
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sockets) != 0) return false;
  const auto owner = std::to_string(getpid());
  const char* args[] = {state_->verifier.c_str(), "--parent-pid", owner.c_str(), nullptr};
  state_->active = launch(args, static_cast<GSubprocessFlags>(
      G_SUBPROCESS_FLAGS_STDOUT_SILENCE | G_SUBPROCESS_FLAGS_STDERR_SILENCE), sockets[1]);
  if (!state_->active) {
    close(sockets[0]);
    return false;
  }
  size_t written = 0;
  while (written < secret.size()) {
    const auto count = send(sockets[0], secret.data() + written, secret.size() - written, MSG_NOSIGNAL);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) break;
    written += count;
  }
  const bool delivered = written == secret.size() && shutdown(sockets[0], SHUT_WR) == 0;
  close(sockets[0]);
  if (!delivered) {
    state_->cancel();
    return false;
  }
  state_->nextVerify = g_get_monotonic_time() + G_TIME_SPAN_SECOND;
  auto* verification = new State::ActiveVerification{state_, std::move(result), ++state_->generation, *epoch};
  g_subprocess_wait_async(state_->active.get(), nullptr, State::verificationEnded, verification);
  return true;
}

}  // namespace nexting::linux_remote
