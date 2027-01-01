#pragma once
#include <algorithm>
#include <deque>
#include <set>
#include <ws2tcpip.h>
#include "json.hpp"
#include "host_input.hpp"
#include "system_audio_sender.hpp"
#include "clipboard_win32.hpp"
#include "wallpaper_win32.hpp"
#include "file_channel.hpp"
#include "video_adaptive_policy.hpp"
#include "capture_recovery.hpp"
#include "frame_marker.hpp"
#include "display_switch.hpp"
#include <future>
#include "terminal_security.hpp"
#include "terminal_buffer.hpp"

#include "virtual_mic_default_input.hpp"
#include "virtual_mic_feeder.hpp"
#include "virtual_mic_protocol.hpp"

// Included after the native peer primitives in this single-translation-unit
// worker. Host sessions opt into the bounded Win32 input adapter below.
namespace native_worker {
using Json = nlohmann::json;
constexpr size_t kLineLimit = 6400000;
constexpr size_t kSdpLimit = 1048576;
constexpr auto kOperationTimeout = std::chrono::seconds(10);

int64_t NowMs() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now().time_since_epoch()).count();
}
struct ProtocolError : std::exception {
  const char* code;
  explicit ProtocolError(const char* value) : code(value) {}
};
[[noreturn]] void Invalid() { throw ProtocolError("invalid_message"); }

void ValidateIceUri(const std::string& uri, const std::string& username, const std::string& credential) {
  if (uri.size() > 2048 || uri.find_first_of(" \t\r\n\0", 0, 5) != std::string::npos) Invalid();
  const auto colon = uri.find(':');
  if (colon == std::string::npos) Invalid();
  const auto scheme = uri.substr(0, colon);
  const bool turn = scheme == "turn" || scheme == "turns";
  if (!turn && scheme != "stun" && scheme != "stuns") Invalid();
  if (turn && (username.empty() || credential.empty())) Invalid();
  auto authority = uri.substr(colon + 1);
  const auto query = authority.find('?');
  if (query != std::string::npos) {
    const auto transport = authority.substr(query);
    if (!turn || (transport != "?transport=udp" && transport != "?transport=tcp") ||
        (scheme == "turns" && transport != "?transport=tcp")) Invalid();
    authority.resize(query);
  }
  if (authority.empty()) Invalid();
  std::string port;
  if (authority.front() == '[') {
    const auto end = authority.find(']');
    if (end == std::string::npos) Invalid();
    IN6_ADDR address{};
    if (InetPtonA(AF_INET6, authority.substr(1, end - 1).c_str(), &address) != 1) Invalid();
    if (end + 1 < authority.size()) {
      if (authority[end + 1] != ':') Invalid();
      port = authority.substr(end + 2);
      if (port.empty()) Invalid();
    }
  } else {
    const auto delimiter = authority.find(':');
    const auto host = authority.substr(0, delimiter);
    if (host.empty() || host.size() > 253 || host.front() == '.' || host.back() == '.' ||
      host.find("..") != std::string::npos) Invalid();
    for (const auto c : host) if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
      (c >= '0' && c <= '9') || c == '-' || c == '.')) Invalid();
    if (delimiter != std::string::npos) {
      port = authority.substr(delimiter + 1);
      if (port.empty()) Invalid();
    }
  }
  if (!port.empty()) {
    unsigned value = 0;
    for (const auto c : port) {
      if (c < '0' || c > '9') Invalid();
      value = value * 10 + static_cast<unsigned>(c - '0');
      if (value > 65535) Invalid();
    }
    if (value == 0) Invalid();
  }
}

// Blocking writes run on a dedicated bounded writer. A slow/missing reader
// cannot prevent the owner thread from observing EOF and stopping capture.
class Output {
  std::mutex mutex_;
  std::condition_variable wake_;
  std::deque<std::string> queue_;
  size_t bytes_ = 0;
  bool terminal_ = false;
  bool file_ = false;
  bool stopping_ = false;
  std::atomic<int64_t> writeStarted_{0};
  std::thread writer_;
 public:
  std::atomic<bool> failed{false};
  Output() { writer_ = std::thread([this] { WriteLoop(); }); }
  bool WriteStalled(int64_t timeoutMs) const {
    const auto now = NowMs();
    const auto started = writeStarted_.load();
    return started != 0 && now - started > timeoutMs;
  }
  void EnableTerminal() { std::lock_guard<std::mutex> lock(mutex_); terminal_ = true; }
  void EnableFile() { std::lock_guard<std::mutex> lock(mutex_); file_ = true; }
  void Send(Json message) {
    auto line = message.dump() + "\n";
    std::lock_guard<std::mutex> lock(mutex_);
    const size_t maxBytes = terminal_ ? nexting::terminal::kTerminalStdoutBytes : file_ ? nexting::file_channel::kStdoutMaxBytes : 12800000;
    const size_t maxFrames = terminal_ ? nexting::terminal::kTerminalStdoutFrames : file_ ? nexting::file_channel::kStdoutMaxFrames : 64;
    if (line.size() > kLineLimit + 1 || !nexting::terminal::QueueFits(bytes_, queue_.size(), line.size(), maxBytes, maxFrames)) {
      failed = true; return;
    }
    bytes_ += line.size(); queue_.push_back(std::move(line)); wake_.notify_one();
  }
  void WriteLoop() {
    for (;;) {
      std::string line;
      {
        std::unique_lock<std::mutex> lock(mutex_);
        wake_.wait(lock, [this] { return stopping_ || !queue_.empty(); });
        if (queue_.empty()) return;
        line = std::move(queue_.front()); queue_.pop_front(); bytes_ -= line.size();
      }
      writeStarted_ = NowMs();
      size_t offset = 0;
      while (offset < line.size()) {
        DWORD written = 0;
        if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), line.data() + offset,
                       static_cast<DWORD>(line.size() - offset), &written, nullptr) || written == 0) {
          failed = true; return;
        }
        offset += written;
      }
      writeStarted_ = 0;
    }
  }
  void Stop() {
    { std::lock_guard<std::mutex> lock(mutex_); stopping_ = true; }
    wake_.notify_one();
    if (failed || WriteStalled(2000)) CancelSynchronousIo(writer_.native_handle());
    writer_.join();
  }
};

class Input {
  static constexpr size_t kPendingLineLimit = 32;
  std::string pending_;
  bool file_ = false;
  char buffer_[4096]{};
  DWORD cursor_ = 0, size_ = 0;
 public:
  bool eof = false;
  std::deque<std::string> lines;
  void EnableFile() { file_ = true; }
  void Poll() {
    // A single reader consumes only already-available bytes of an inherited
    // pipe. No blocking getline or detached reader can delay teardown.
    const int maxBatches = file_ ? 64 : 16;
    const size_t maxLines = file_ ? 256 : kPendingLineLimit;
    for (int batch = 0; batch < maxBatches && lines.size() < maxLines; ++batch) {
      if (cursor_ == size_) {
        DWORD available = 0;
        if (!PeekNamedPipe(GetStdHandle(STD_INPUT_HANDLE), nullptr, 0, nullptr, &available, nullptr)) {
          if (GetLastError() != ERROR_BROKEN_PIPE) throw ProtocolError("invalid_message");
          if (!pending_.empty()) throw ProtocolError("invalid_message");
          eof = true; return;
        }
        if (!available) return;
        cursor_ = 0;
        if (!ReadFile(GetStdHandle(STD_INPUT_HANDLE), buffer_, (std::min)(available, DWORD(sizeof(buffer_))), &size_, nullptr)) {
          throw ProtocolError("invalid_message");
        }
      }
      // Output acknowledgements can arrive close together. Leave the rest of
      // this read for the next poll while the owner handles the queued lines.
      while (cursor_ < size_ && lines.size() < maxLines) {
        const char byte = buffer_[cursor_++];
        if (byte == '\n') {
          if (!pending_.empty() && pending_.back() == '\r') pending_.pop_back();
          lines.push_back(std::move(pending_)); pending_.clear();
        } else {
          if (pending_.size() == kLineLimit) throw ProtocolError("message_too_large");
          pending_.push_back(byte);
        }
      }
    }
  }
};

Json Parse(const std::string& text) {
  // Bound nesting before the DOM parser allocates recursively. Reject duplicate
  // keys rather than silently choosing one of two conflicting identities.
  std::vector<std::set<std::string>> keys;
  const auto callback = [&keys](int depth, Json::parse_event_t event, Json& value) {
    if (depth > 16) Invalid();
    if (event == Json::parse_event_t::object_start) keys.emplace_back();
    else if (event == Json::parse_event_t::key) {
      if (keys.empty() || !keys.back().insert(value.get<std::string>()).second) Invalid();
    } else if (event == Json::parse_event_t::object_end) keys.pop_back();
    return true;
  };
  try {
    auto value = Json::parse(text, callback);
    if (!value.is_object()) Invalid();
    return value;
  } catch (const ProtocolError&) { throw; }
  catch (const Json::exception&) { Invalid(); }
}
std::string Text(const Json& object, const char* key, size_t maximum, bool empty = false) {
  if (!object.contains(key) || !object[key].is_string()) Invalid();
  auto value = object[key].get<std::string>();
  if ((!empty && value.empty()) || value.size() > maximum || value.find('\0') != std::string::npos) Invalid();
  return value;
}
int Integer(const Json& object, const char* key, int minimum, int maximum) {
  if (!object.contains(key) || !object[key].is_number_integer()) Invalid();
  const auto value = object[key].get<int64_t>();
  if (value < minimum || value > maximum) Invalid();
  return static_cast<int>(value);
}
void Keys(const Json& message, std::initializer_list<const char*> extra) {
  std::set<std::string> allowed{"version", "type", "requestId", "accountId", "sessionId", "generation"};
  for (auto key : extra) allowed.insert(key);
  for (auto it = message.begin(); it != message.end(); ++it) if (!allowed.count(it.key())) Invalid();
}
bool SafeId(const std::string& value) {
  return std::all_of(value.begin(), value.end(), [](unsigned char c) {
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.' || c == ':';
  });
}
bool Uuid(const std::string& value) {
  if (value.size() != 36) return false;
  for (size_t i = 0; i < value.size(); ++i) {
    if (i == 8 || i == 13 || i == 18 || i == 23) { if (value[i] != '-') return false; }
    else if (!((value[i] >= '0' && value[i] <= '9') || (value[i] >= 'a' && value[i] <= 'f') || (value[i] >= 'A' && value[i] <= 'F'))) return false;
  }
  return true;
}
struct Identity {
  std::string account, session, generation;
  static Identity Read(const Json& message) {
    Identity result{Text(message, "accountId", 128), Text(message, "sessionId", 36), Text(message, "generation", 64)};
    if (!Uuid(result.session)) Invalid();
    return result;
  }
  bool Same(const Identity& other) const { return account == other.account && session == other.session && generation == other.generation; }
};
struct Completion {
  bool ok = false;
  std::string sdp;
};
struct Operation {
  std::string request, type, stage;
  std::future<Completion> future;
  Clock::time_point deadline;
  std::string sdp;
};
struct QueuedCandidate { std::string request; Candidate candidate; };

// Relays captured I420 frames into a custom video source while stamping the
// active display-switch pixel marker on the Y plane. Detached back to the
// zero-copy desktop track once display.presented arrives or the marker expires.
class DisplayMarkerRelay final
    : public rtc::RTCVideoRenderer<rtc::scoped_refptr<rtc::RTCVideoFrame>> {
 public:
  DisplayMarkerRelay(
      rtc::scoped_refptr<rtc::RTCVideoSource> target,
      uint32_t token)
      : target_(std::move(target)), activeToken_(token) {}

  void Stop() noexcept {
    active_.store(false, std::memory_order_release);
  }
  uint32_t LastPushedToken() const noexcept {
    return pushedToken_.load(std::memory_order_acquire);
  }

  void OnFrame(rtc::scoped_refptr<rtc::RTCVideoFrame> frame) override {
    if (!active_.load(std::memory_order_acquire) || !frame || !target_) return;
    const int width = frame->width();
    const int height = frame->height();
    if (width <= 0 || height <= 0) return;
    const uint8_t* srcY = frame->DataY();
    const uint8_t* srcU = frame->DataU();
    const uint8_t* srcV = frame->DataV();
    const int strideY = frame->StrideY();
    const int strideU = frame->StrideU();
    const int strideV = frame->StrideV();
    const int chromaWidth = (width + 1) / 2;
    if (!srcY || !srcU || !srcV || strideY < width || strideU < chromaWidth || strideV < chromaWidth) {
      return;
    }
    const uint32_t token = activeToken_.load(std::memory_order_acquire);
    const std::optional<uint32_t> marker =
        token != 0u ? std::optional<uint32_t>(token) : std::nullopt;
    bool stamped = false;
    rtc::scoped_refptr<rtc::RTCVideoFrame> output;
    {
      std::lock_guard<std::mutex> lock(frameMutex_);
      if (!active_.load(std::memory_order_acquire)) return;
      if (!nexting::frame_marker::CopyAndStampYPlane(
              yPlane_, srcY, strideY, width, height, marker, &stamped)) {
        return;
      }
      output = rtc::RTCVideoFrame::Create(
          width, height, yPlane_.data(), width, srcU, strideU, srcV, strideV);
    }
    if (!output || !active_.load(std::memory_order_acquire)) return;
    target_->OnCapturedFrame(output);
    if (token != 0u && stamped) {
      pushedToken_.store(token, std::memory_order_release);
    }
  }

 private:
  rtc::scoped_refptr<rtc::RTCVideoSource> target_;
  std::atomic<uint32_t> activeToken_{0};
  std::atomic<uint32_t> pushedToken_{0};
  std::atomic<bool> active_{true};
  std::mutex frameMutex_;
  std::vector<uint8_t> yPlane_;
};

class Session final : public rtc::DesktopCapturerObserver {
  Output& output_;
  Identity identity_;
  bool bound_ = false, initialized_ = false, sockets_ = false, factoryInitialized_ = false;
  bool remoteDescription_ = false, closing_ = false;
  bool peerInitialized_ = false;
  int captureFps_ = 0;
  std::string role_;
  bool terminalOnly_ = false, terminalAdmitted_ = false, admissionSeen_ = false, terminalChannelsReady_ = false;
  bool fileOnly_ = false, fileRequested_ = false;
  bool micOnly_ = false, micRequested_ = false, micAutoSwitch_ = true;
  std::atomic<bool> micChannelOpen_{false};
  bool micChannelWasOpen_ = false;
  std::atomic<bool> micDriverIoError_{false};
  std::atomic<bool> micTransportLost_{false};
  std::mutex micInboxMutex_;
  std::deque<std::string> micInbox_;
  size_t micInboxBytes_ = 0;
  rtc::scoped_refptr<rtc::RTCRtpTransceiver> micTransceiver_;
  std::unique_ptr<nexting::virtual_mic::DriverFeeder> micFeeder_;
  std::unique_ptr<nexting::virtual_mic::TemporaryDefaultInputController>
      micDefaultInput_;
  std::unique_ptr<nexting::virtual_mic::DefaultInputWatcher> micDefaultWatcher_;
  nexting::virtual_mic::GatePolicy micPolicy_;
  nexting::virtual_mic::PerTakeSwitchPolicy micSwitchPolicy_;
  std::optional<nexting::virtual_mic::HotkeySpec> micHeldHotkey_;
  int64_t nextMicPollMs_ = 0;
  std::string lastMicStateEmitted_;
  std::atomic<bool> fileChannelOpen_{false};
  std::optional<bool> fileChannelEmitted_;
  std::atomic<bool> fileInboxFailed_{false};
  bool fileFlowPaused_ = false;
  std::mutex fileInboxMutex_;
  std::deque<std::string> fileInbox_;
  size_t fileInboxBytes_ = 0;
  std::deque<std::string> fileOutQueue_;
  size_t fileOutBytes_ = 0;
  std::string terminalHost_, admissionRequest_;
  Json terminalContext_, terminalChallenge_, promptChallenge_;
  nexting::terminal::Observation challengeOs_;
  std::unique_ptr<nexting::terminal::OsMonitor> terminalOs_;
  uint64_t lastOsEpoch_ = 0;
  int64_t nextOs_ = 0, nextPasswordAttempt_ = 0;
  std::atomic<bool> passwordCancelled_{false}, terminalInboxFailed_{false}, terminalTransportLost_{false};
  std::future<nexting::terminal::Secret> passwordFuture_;
  std::mutex terminalInboxMutex_;
  std::deque<std::pair<std::string,std::string>> terminalInbox_;
  size_t terminalInboxBytes_ = 0, terminalControlBytes_=0, terminalOutputBytes_=0;
  std::deque<std::string> terminalControlQueue_,terminalOutputQueue_;

  std::set<std::string> requests_;
  FrameCounter captured_, decoded_;
  Peer peer_{decoded_, ""};
  rtc::scoped_refptr<rtc::RTCPeerConnectionFactory> factory_;
  rtc::scoped_refptr<rtc::RTCMediaConstraints> constraints_;
  rtc::scoped_refptr<rtc::RTCDesktopCapturer> capturer_;
  rtc::scoped_refptr<rtc::RTCVideoSource> source_;
  rtc::scoped_refptr<rtc::RTCVideoTrack> track_;
  rtc::scoped_refptr<rtc::RTCVideoSource> customVideoSource_;
  rtc::scoped_refptr<rtc::RTCVideoTrack> markedTrack_;
  std::unique_ptr<DisplayMarkerRelay> displayMarkerRelay_;
  nexting::display_switch::Controller displaySwitch_;
  struct PendingDisplayTarget {
    HMONITOR monitor = nullptr;
    Json catalog = Json::array();
    nexting::input::Display display{};
    nexting::input::Rect desktop{};
  };
  std::optional<PendingDisplayTarget> pendingDisplayTarget_;
  std::mutex displaySwitchInboxMutex_;
  std::optional<nexting::display_switch::ControlMessage> pendingDisplaySelect_;
  std::deque<uint32_t> pendingDisplayPresented_;
  rtc::scoped_refptr<rtc::RTCRtpSender> videoSender_;
  nexting::video_adaptive::Preset initialQualityPreset_ = nexting::video_adaptive::Preset::Auto;
  std::optional<int> initialViewportLongestEdge_;
  nexting::video_adaptive::ProgressiveAdaptivePolicy videoAdaptive_;
  std::mutex feedbackMutex_;
  std::optional<nexting::video_adaptive::ReceiverFeedback> pendingFeedback_;
  uint64_t lastFeedbackSequence_ = 0;
  bool playoutLimited_ = false;
  bool decodeLimited_ = false;
  bool remoteThermalLimited_ = false;
  int64_t lastFeedbackMs_ = 0;
  uint64_t lastEncodedFrames_ = 0;
  int64_t lastAdaptiveTickMs_ = 0;
  rtc::scoped_refptr<rtc::RTCAudioSource> audioSource_;
  rtc::scoped_refptr<rtc::RTCAudioTrack> audioTrack_;
  rtc::scoped_refptr<rtc::RTCRtpTransceiver> audioTransceiver_;
  std::unique_ptr<nexting::audio::Sender> audioSender_;
  bool audioRequested_ = false;
  std::string audioFailure_ = "none";
  // Clipboard sync: only a claim with the `clipboard` scope creates any of this.
  bool clipboardRequested_ = false;
  std::unique_ptr<nexting::clipboard::Session> clipboard_;
  std::unique_ptr<nexting::clipboard::win32::Watcher> clipboardWatcher_;
  std::mutex clipboardInboxMutex_;
  std::deque<std::string> clipboardInbox_;
  size_t clipboardInboxBytes_ = 0;
  nexting::clipboard::Counters clipboardEmitted_;
  std::string clipboardStateEmitted_;
  std::unique_ptr<Operation> operation_;
  std::deque<QueuedCandidate> queuedCandidates_;
  rtc::RTCPeerConnectionState lastState_ = rtc::RTCPeerConnectionStateNew;
  Clock::time_point nextStats_ = Clock::now();
  std::future<Stats> statsFuture_;
  Clock::time_point statsDeadline_;
  nexting::input::Win32Sink inputSink_;
  std::unique_ptr<nexting::host_input::HostInputAdapter> input_;
  bool inputRequested_ = false;
  bool inputApproved_ = false;
  std::uint64_t inputEpoch_ = 0;
  std::atomic<bool> captureHealthy_{true};
  std::atomic<bool> switchingDisplayCapture_{false};
  std::atomic<bool> topologyInvalidated_{false};
  nexting::capture_recovery::Policy captureRecovery_;
  bool startCaptureAfterOffer_ = false;
  bool captureStarted_ = false;
  uint64_t captureStartFrames_ = 0;
  bool lastInputReady_ = false;
  std::atomic<bool> captureRecoveryNeedsEpoch_{false};
  std::uint64_t lastRecoverySignalEpoch_ = 0;
  HMONITOR captureMonitor_ = nullptr;
  Json displayCatalog_ = Json::array();
  nexting::input::Display captureDisplay_{};
  nexting::input::Rect captureDesktop_{};
  Input* inputPipe_ = nullptr;
 public:
  std::string currentRequest;
  explicit Session(Output& output, Input* inputPipe = nullptr) : output_(output), inputPipe_(inputPipe) {}
  bool Bound() const { return bound_; }
  void Emit(const char* type, const Json& request = nullptr, Json body = Json::object()) {
    if (!bound_) return;
    body["version"] = 1; body["type"] = type; body["requestId"] = request;
    body["accountId"] = identity_.account; body["sessionId"] = identity_.session; body["generation"] = identity_.generation;
    output_.Send(std::move(body));
  }
  void Error(const char* code) {
    if (bound_) Emit("peer.error", currentRequest.empty() ? Json(nullptr) : Json(currentRequest), {{"code", code}, {"fatal", true}});
    else output_.Send({{"version", 1}, {"type", "worker.error"}, {"code", code}, {"fatal", true}});
  }
  nexting::input::Rect InputRect(const Json& object, const char* key) {
    if (!object.contains(key) || !object[key].is_object()) Invalid();
    const auto& value = object[key];
    for (auto it = value.begin(); it != value.end(); ++it) {
      if (it.key() != "x" && it.key() != "y" && it.key() != "width" && it.key() != "height") Invalid();
    }
    const auto number = [&value](const char* name) {
      if (!value.contains(name) || !value[name].is_number()) Invalid();
      const auto result = value[name].get<double>();
      if (!std::isfinite(result) || std::abs(result) > 10000000.0) Invalid();
      return result;
    };
    return {number("x"), number("y"), number("width"), number("height")};
  }
  nexting::host_input::HostInputConfig InputConfig(const Json& object, const Identity& identity) {
    if (!object.is_object()) Invalid();
    for (auto it = object.begin(); it != object.end(); ++it) {
      if (it.key() != "inputEpoch" && it.key() != "display" && it.key() != "desktop" && it.key() != "gate") Invalid();
    }
    if (!object.contains("inputEpoch") || (!object["inputEpoch"].is_number_unsigned() &&
        (!object["inputEpoch"].is_number_integer() || object["inputEpoch"].get<std::int64_t>() < 0))) Invalid();
    const auto epoch = object["inputEpoch"].get<std::uint64_t>();
    if (epoch > nexting::input::maximumEpoch || !object.contains("display")) Invalid();
    const auto& display = object.at("display");
    if (!display.is_object() || !display.contains("id") || !display["id"].is_string() || display["id"].get<std::string>().size() > 256 ||
        !display.contains("physical") || !display.contains("encodedWidth") || !display.contains("encodedHeight") ||
        !display["encodedWidth"].is_number() || !display["encodedHeight"].is_number()) Invalid();
    const auto width = display["encodedWidth"].get<double>(), height = display["encodedHeight"].get<double>();
    nexting::input::Display selected{display["id"].get<std::string>(), InputRect(display, "physical"), width, height};
    const auto desktop = InputRect(object, "desktop");
    const auto& gate = object.at("gate");
    if (!gate.is_object()) Invalid();
    for (const char* key : {"viewApproved", "inputApproved", "mediaReady", "framePresented", "interactiveDesktop"})
      if (!gate.contains(key) || !gate[key].is_boolean()) Invalid();
    nexting::input::Gate evidence{gate["viewApproved"].get<bool>(), gate["inputApproved"].get<bool>(), gate["mediaReady"].get<bool>(), gate["framePresented"].get<bool>(), gate["interactiveDesktop"].get<bool>()};
    return {nexting::input::Identity{identity.account, identity.session, identity.generation}, epoch, std::move(selected), desktop, evidence};
  }
  void InputRequest(const Json& object) {
    if (!object.is_object()) Invalid();
    for (auto it = object.begin(); it != object.end(); ++it)
      if (it.key() != "inputEpoch" && it.key() != "inputApproved") Invalid();
    if (!object.contains("inputEpoch") || (!object["inputEpoch"].is_number_unsigned() &&
        (!object["inputEpoch"].is_number_integer() || object["inputEpoch"].get<std::int64_t>() < 0)) ||
        !object.contains("inputApproved") || !object["inputApproved"].is_boolean()) Invalid();
    inputEpoch_ = object["inputEpoch"].get<std::uint64_t>();
    if (inputEpoch_ > nexting::input::maximumEpoch || inputEpoch_ == 0) Invalid();
    inputApproved_ = object["inputApproved"].get<bool>();
    inputRequested_ = true;
  }
  static bool SetPerMonitorDpiAwareness() {
    // GetMonitorInfo/GetSystemMetrics must report physical pixels.  An already
    // configured process returns ACCESS_DENIED; that is still a valid context.
    if (SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) return true;
    // Windows 7/older host shims may report CALL_NOT_IMPLEMENTED.  Continue
    // with the process's existing context; geometry association below still
    // rejects unverified sources.
    return true;
  }
  struct MonitorLookup { std::wstring name; HMONITOR result = nullptr; };
  static BOOL CALLBACK FindMonitorByName(HMONITOR monitor, HDC, LPRECT, LPARAM value) {
    auto* lookup = reinterpret_cast<MonitorLookup*>(value);
    MONITORINFOEXW info{}; info.cbSize = sizeof(info);
    if (GetMonitorInfoW(monitor, &info) && lookup->name == info.szDevice) {
      lookup->result = monitor;
      return FALSE;
    }
    return TRUE;
  }
  static BOOL CALLBACK FindPrimaryMonitor(HMONITOR monitor, HDC, LPRECT, LPARAM value) {
    auto* result = reinterpret_cast<HMONITOR*>(value);
    MONITORINFO info{}; info.cbSize = sizeof(info);
    if (GetMonitorInfoW(monitor, &info) && (info.dwFlags & MONITORINFOF_PRIMARY)) {
      *result = monitor;
      return FALSE;
    }
    return TRUE;
  }
  static BOOL CALLBACK FindAnyMonitor(HMONITOR monitor, HDC, LPRECT, LPARAM value) {
    auto* result = reinterpret_cast<HMONITOR*>(value);
    if (!*result) *result = monitor;
    return TRUE;
  }
  static bool SourceMonitor(const std::string& id, HMONITOR* result) {
    if (!result || id.empty() || id.size() > 32) return false;
    try {
      std::size_t used = 0;
      const auto raw = std::stoull(id, &used, 0);
      if (used != id.size()) return false;
      // libwebrtc's primary-screen source is the stable id 0. Resolve it by
      // the OS primary flag rather than enumeration position.
      if (raw == 0) {
        HMONITOR primary = nullptr;
        EnumDisplayMonitors(nullptr, nullptr, &FindPrimaryMonitor, reinterpret_cast<LPARAM>(&primary));
        // Headless/RDP sessions can omit MONITORINFOF_PRIMARY.  Source id 0
        // still denotes the SDK primary source, so use the sole/first OS
        // monitor only in that explicitly identified fallback case.
        if (!primary) EnumDisplayMonitors(nullptr, nullptr, &FindAnyMonitor, reinterpret_cast<LPARAM>(&primary));
        if (primary) { *result = primary; return true; }
      }
      // Some m144 Windows builds expose a one-based display ordinal. Resolve
      // that ordinal through the OS device name before treating the value as
      // an HMONITOR pointer.
      if (raw > 0 && raw <= 64) {
        MonitorLookup lookup;
        lookup.name = L"\\\\.\\DISPLAY" + std::to_wstring(raw);
        EnumDisplayMonitors(nullptr, nullptr, &FindMonitorByName, reinterpret_cast<LPARAM>(&lookup));
        if (lookup.result) { *result = lookup.result; return true; }
      }
      const auto monitor = reinterpret_cast<HMONITOR>(static_cast<uintptr_t>(raw));
      MONITORINFO info{}; info.cbSize = sizeof(info);
      if (GetMonitorInfoW(monitor, &info)) { *result = monitor; return true; }
    } catch (...) { /* device-name fallback below */ }
    // Some pinned SDK builds expose the Windows device name instead of the
    // HMONITOR value. Resolve that name through GetMonitorInfo, never by list
    // position, so source/display association remains genuine.
    if (id.rfind("\\\\.\\", 0) == 0) {
      MonitorLookup lookup;
      lookup.name.assign(id.begin(), id.end());
      EnumDisplayMonitors(nullptr, nullptr, &FindMonitorByName, reinterpret_cast<LPARAM>(&lookup));
      if (lookup.result) { *result = lookup.result; return true; }
    }
    return false;
  }
  static bool MonitorRect(HMONITOR monitor, RECT* result, DWORD* flags = nullptr) {
    if (!monitor || !result) return false;
    MONITORINFO info{}; info.cbSize = sizeof(info);
    if (!GetMonitorInfoW(monitor, &info)) return false;
    *result = info.rcMonitor;
    if (flags) *flags = info.dwFlags;
    return true;
  }
  bool InteractiveDesktop() const {
    HDESK desktop = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!desktop) return false;
    CloseDesktop(desktop);
    return true;
  }
  void ConfigureInputGate(const Json& message) {
    Keys(message, {"inputEpoch"});
    if (!input_ || !message.contains("inputEpoch") || !message["inputEpoch"].is_number_unsigned() &&
        (!message["inputEpoch"].is_number_integer() || message["inputEpoch"].get<std::int64_t>() < 0) ||
        role_ != "host") Invalid();
    const auto epoch = message["inputEpoch"].get<std::uint64_t>();
    // The host advances the epoch after a transport outage; an older one is never reopened.
    if (epoch < inputEpoch_) throw ProtocolError("input_epoch_mismatch");
    if (epoch > inputEpoch_) {
      if (displaySwitch_.IsMarkerActive()) {
        DetachDisplayMarkerRelay(true);
        displaySwitch_.Reset();
        pendingDisplayTarget_.reset();
        ApplyVideoSenderTarget(videoAdaptive_.CurrentTarget());
      }
      if (!input_->advanceEpoch(epoch)) throw ProtocolError("input_epoch_mismatch");
      inputEpoch_ = epoch;
      lastInputReady_ = input_->ready();
    }
    // A readiness pull must use the same real-frame/topology/desktop gate as
    // the periodic host check; IsRunning alone is not capture evidence.
    RefreshCaptureGate();
    Emit("peer.inputConfigured", currentRequest, {{"inputEpoch", inputEpoch_}, {"ready", input_->ready()}});
  }
  Json DisplayCatalog() const {
    return displayCatalog_;
  }
  void SendDisplayCatalog() noexcept {
    if (role_ != "host" || !peerInitialized_ || captureDisplay_.id.empty()) return;
    try {
      auto displays = DisplayCatalog();
      if (displays.empty()) return;
      peer_.SendChannel("control", Json{{"protocolVersion", {{"major", 1}, {"minor", 0}}},
        {"type", "displayList"}, {"displays", std::move(displays)}, {"activeId", captureDisplay_.id}}.dump());
    } catch (...) { }
  }
  void SendDisplayActive(const std::string& displayId, std::optional<uint32_t> frameMarkerToken) noexcept {
    if (role_ != "host" || !peerInitialized_ || displayId.empty()) return;
    try {
      Json payload = {
        {"protocolVersion", {{"major", 1}, {"minor", 0}}},
        {"type", "displayActive"},
        {"displayId", displayId},
      };
      if (frameMarkerToken.has_value()) payload["frameMarkerToken"] = *frameMarkerToken;
      (void)peer_.SendChannel("control", payload.dump());
    } catch (...) { }
  }
  void DetachDisplayMarkerRelay(bool restoreDirectTrack) noexcept {
    if (restoreDirectTrack && videoSender_ && track_) {
      (void)videoSender_->set_track(track_);
    }
    if (displayMarkerRelay_) {
      displayMarkerRelay_->Stop();
      if (track_) track_->RemoveRenderer(displayMarkerRelay_.get());
      displayMarkerRelay_.reset();
    }
    markedTrack_ = nullptr;
    customVideoSource_ = nullptr;
  }
  bool AttachDisplayMarkerRelay(uint32_t token) noexcept {
    if (!factory_ || !videoSender_ || !track_ || token == 0u) return false;
    try {
      DetachDisplayMarkerRelay(false);
      auto customSource = factory_->CreateCustomVideoSource("desktop-marked", constraints_);
      if (!customSource) return false;
      auto markedTrack = factory_->CreateVideoTrack(customSource, "desktop-video-marked");
      if (!markedTrack) return false;
      auto relay = std::make_unique<DisplayMarkerRelay>(customSource, token);
      if (!videoSender_->set_track(markedTrack)) return false;
      customVideoSource_ = std::move(customSource);
      markedTrack_ = std::move(markedTrack);
      displayMarkerRelay_ = std::move(relay);
      track_->AddRenderer(displayMarkerRelay_.get());
      ApplyVideoSenderTarget(videoAdaptive_.CurrentTarget());
      return true;
    } catch (...) {
      DetachDisplayMarkerRelay(true);
      return false;
    }
  }
  bool RestoreCaptureOnCurrentDisplay() noexcept {
    if (role_ != "host" || !factory_ || !videoSender_ || closing_ || captureDisplay_.id.empty()) return false;
    try {
      DetachDisplayMarkerRelay(false);
      if (capturer_) {
        capturer_->DeRegisterDesktopCapturerObserver();
        capturer_->Stop();
      }
      if (track_) track_->RemoveRenderer(&captured_);
      capturer_ = nullptr;
      source_ = nullptr;
      track_ = nullptr;

      auto desktop = factory_->GetDesktopDevice();
      if (!desktop) return false;
      auto screens = desktop->GetDesktopMediaList(rtc::kScreen);
      if (!screens || screens->UpdateSourceList(true, false) < 1) return false;
      rtc::scoped_refptr<rtc::MediaSource> selected;
      for (int index = 0; index < screens->GetSourceCount(); ++index) {
        const auto source = screens->GetSource(index);
        if (source && source->id().std_string() == captureDisplay_.id) {
          selected = source;
          break;
        }
      }
      if (!selected) return false;
      auto nextCapturer = desktop->CreateDesktopCapturer(selected, false);
      if (!nextCapturer) return false;
      nextCapturer->RegisterDesktopCapturerObserver(this);
      auto nextSource = factory_->CreateDesktopSource(nextCapturer, "desktop", constraints_);
      if (!nextSource) {
        nextCapturer->DeRegisterDesktopCapturerObserver();
        return false;
      }
      auto nextTrack = factory_->CreateVideoTrack(nextSource, "desktop-video");
      if (!nextTrack) {
        nextCapturer->DeRegisterDesktopCapturerObserver();
        return false;
      }
      nextTrack->AddRenderer(&captured_);
      if (!videoSender_->set_track(nextTrack)) {
        nextTrack->RemoveRenderer(&captured_);
        nextCapturer->DeRegisterDesktopCapturerObserver();
        return false;
      }
      captureHealthy_ = true;
      if (nextCapturer->Start(static_cast<uint32_t>(captureFps_)) != rtc::RTCDesktopCapturer::CS_RUNNING) {
        nextTrack->RemoveRenderer(&captured_);
        nextCapturer->DeRegisterDesktopCapturerObserver();
        nextCapturer->Stop();
        return false;
      }
      capturer_ = nextCapturer;
      source_ = nextSource;
      track_ = nextTrack;
      ApplyVideoSenderTarget(videoAdaptive_.CurrentTarget());
      return true;
    } catch (...) {
      return false;
    }
  }
  void HandleDisplaySwitchFailure() noexcept {
    switchingDisplayCapture_.store(false, std::memory_order_release);
    displaySwitch_.Reset();
    pendingDisplayTarget_.reset();
    DetachDisplayMarkerRelay(false);
    if (!RestoreCaptureOnCurrentDisplay()) {
      (void)RebuildCapturer();
    }
    SendDisplayCatalog();
    SendDisplayActive(captureDisplay_.id, std::nullopt);
  }
  void BeginDisplaySwitch(const std::string& targetId) noexcept {
    if (role_ != "host" || !factory_ || !videoSender_ || closing_ || !captureStarted_) {
      SendDisplayCatalog();
      SendDisplayActive(captureDisplay_.id, std::nullopt);
      return;
    }
    try {
      auto desktop = factory_->GetDesktopDevice();
      if (!desktop) {
        SendDisplayCatalog();
        SendDisplayActive(captureDisplay_.id, std::nullopt);
        return;
      }
      auto screens = desktop->GetDesktopMediaList(rtc::kScreen);
      if (!screens || screens->UpdateSourceList(true, false) < 1) {
        SendDisplayCatalog();
        SendDisplayActive(captureDisplay_.id, std::nullopt);
        return;
      }
      rtc::scoped_refptr<rtc::MediaSource> targetSource;
      for (int index = 0; index < screens->GetSourceCount(); ++index) {
        const auto source = screens->GetSource(index);
        if (source && source->id().std_string() == targetId) {
          targetSource = source;
          break;
        }
      }
      if (!targetSource) {
        try {
          HMONITOR keepMonitor = nullptr;
          displayCatalog_ = BuildDisplayCatalog(screens, captureDisplay_.id, &keepMonitor);
          if (keepMonitor) captureMonitor_ = keepMonitor;
        } catch (...) { }
        SendDisplayCatalog();
        SendDisplayActive(captureDisplay_.id, std::nullopt);
        return;
      }
      HMONITOR targetMonitor = nullptr;
      Json nextCatalog = BuildDisplayCatalog(screens, targetId, &targetMonitor);
      if (!targetMonitor) SourceMonitor(targetId, &targetMonitor);
      RECT desktopRect{
        GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
        GetSystemMetrics(SM_XVIRTUALSCREEN) + GetSystemMetrics(SM_CXVIRTUALSCREEN),
        GetSystemMetrics(SM_YVIRTUALSCREEN) + GetSystemMetrics(SM_CYVIRTUALSCREEN)};
      RECT monitor{};
      if (!targetMonitor || !MonitorRect(targetMonitor, &monitor) ||
          monitor.right <= monitor.left || monitor.bottom <= monitor.top ||
          desktopRect.right <= desktopRect.left || desktopRect.bottom <= desktopRect.top) {
        SendDisplayCatalog();
        SendDisplayActive(captureDisplay_.id, std::nullopt);
        return;
      }
      const nexting::input::Display nextDisplay{
        targetId,
        {static_cast<double>(monitor.left), static_cast<double>(monitor.top),
         static_cast<double>(monitor.right - monitor.left), static_cast<double>(monitor.bottom - monitor.top)},
        static_cast<double>(monitor.right - monitor.left),
        static_cast<double>(monitor.bottom - monitor.top)};
      const nexting::input::Rect nextDesktop{
        static_cast<double>(desktopRect.left), static_cast<double>(desktopRect.top),
        static_cast<double>(desktopRect.right - desktopRect.left), static_cast<double>(desktopRect.bottom - desktopRect.top)};
      const auto& r = nextDisplay.physical;
      if (!nexting::input::validDisplay(nextDisplay) || !nexting::input::validRect(nextDesktop) ||
          r.x < nextDesktop.x || r.y < nextDesktop.y ||
          r.x + r.width > nextDesktop.x + nextDesktop.width ||
          r.y + r.height > nextDesktop.y + nextDesktop.height) {
        SendDisplayCatalog();
        SendDisplayActive(captureDisplay_.id, std::nullopt);
        return;
      }
      if (input_) (void)input_->releaseHeld();

      PendingDisplayTarget nextTarget{targetMonitor, std::move(nextCatalog), nextDisplay, nextDesktop};
      const uint32_t token = displaySwitch_.BeginSwitch(targetId, captureDisplay_.id, NowMs());
      switchingDisplayCapture_.store(true, std::memory_order_release);

      if (targetId == captureDisplay_.id && track_ && capturer_ && capturer_->IsRunning()) {
        pendingDisplayTarget_ = std::move(nextTarget);
        if (!AttachDisplayMarkerRelay(token)) {
          switchingDisplayCapture_.store(false, std::memory_order_release);
          displaySwitch_.Reset();
          pendingDisplayTarget_.reset();
          SendDisplayCatalog();
          SendDisplayActive(captureDisplay_.id, std::nullopt);
        }
        return;
      }

      DetachDisplayMarkerRelay(false);
      if (capturer_) {
        capturer_->DeRegisterDesktopCapturerObserver();
        capturer_->Stop();
      }
      if (track_) track_->RemoveRenderer(&captured_);
      capturer_ = nullptr;
      source_ = nullptr;
      track_ = nullptr;

      auto nextCapturer = desktop->CreateDesktopCapturer(targetSource, false);
      if (!nextCapturer) { HandleDisplaySwitchFailure(); return; }
      nextCapturer->RegisterDesktopCapturerObserver(this);
      auto nextSource = factory_->CreateDesktopSource(nextCapturer, "desktop", constraints_);
      if (!nextSource) {
        nextCapturer->DeRegisterDesktopCapturerObserver();
        HandleDisplaySwitchFailure();
        return;
      }
      auto nextTrack = factory_->CreateVideoTrack(nextSource, "desktop-video");
      if (!nextTrack) {
        nextCapturer->DeRegisterDesktopCapturerObserver();
        HandleDisplaySwitchFailure();
        return;
      }
      auto customSource = factory_->CreateCustomVideoSource("desktop-marked", constraints_);
      if (!customSource) {
        nextCapturer->DeRegisterDesktopCapturerObserver();
        HandleDisplaySwitchFailure();
        return;
      }
      auto markedTrack = factory_->CreateVideoTrack(customSource, "desktop-video-marked");
      if (!markedTrack) {
        nextCapturer->DeRegisterDesktopCapturerObserver();
        HandleDisplaySwitchFailure();
        return;
      }
      auto relay = std::make_unique<DisplayMarkerRelay>(customSource, token);
      nextTrack->AddRenderer(&captured_);
      nextTrack->AddRenderer(relay.get());
      if (!videoSender_->set_track(markedTrack)) {
        relay->Stop();
        nextTrack->RemoveRenderer(relay.get());
        nextTrack->RemoveRenderer(&captured_);
        nextCapturer->DeRegisterDesktopCapturerObserver();
        HandleDisplaySwitchFailure();
        return;
      }
      captureHealthy_ = true;
      if (nextCapturer->Start(static_cast<uint32_t>(captureFps_)) != rtc::RTCDesktopCapturer::CS_RUNNING) {
        relay->Stop();
        nextTrack->RemoveRenderer(relay.get());
        nextTrack->RemoveRenderer(&captured_);
        nextCapturer->DeRegisterDesktopCapturerObserver();
        nextCapturer->Stop();
        HandleDisplaySwitchFailure();
        return;
      }

      capturer_ = std::move(nextCapturer);
      source_ = std::move(nextSource);
      track_ = std::move(nextTrack);
      customVideoSource_ = std::move(customSource);
      markedTrack_ = std::move(markedTrack);
      displayMarkerRelay_ = std::move(relay);
      pendingDisplayTarget_ = std::move(nextTarget);
      ApplyVideoSenderTarget(videoAdaptive_.CurrentTarget());
    } catch (...) {
      HandleDisplaySwitchFailure();
    }
  }
  void TickDisplaySwitch() noexcept {
    if (role_ != "host" || closing_) return;
    std::optional<nexting::display_switch::ControlMessage> pendingSelect;
    std::deque<uint32_t> pendingPresented;
    {
      std::lock_guard<std::mutex> lock(displaySwitchInboxMutex_);
      pendingSelect.swap(pendingDisplaySelect_);
      pendingPresented.swap(pendingDisplayPresented_);
    }
    for (const uint32_t presentedToken : pendingPresented) {
      if (displaySwitch_.OnDisplayPresented(presentedToken)) {
        DetachDisplayMarkerRelay(true);
        ApplyVideoSenderTarget(videoAdaptive_.CurrentTarget());
      }
    }
    if (pendingSelect.has_value()) {
      const bool authorized = input_ && input_->acceptsControl(pendingSelect->epoch, pendingSelect->generation);
      if (authorized) {
        BeginDisplaySwitch(pendingSelect->displayId);
      } else if (pendingSelect->epoch == inputEpoch_ &&
                 (!pendingSelect->generation || *pendingSelect->generation == identity_.generation)) {
        SendDisplayCatalog();
        SendDisplayActive(captureDisplay_.id, std::nullopt);
      }
    }
    if (displaySwitch_.IsSwitchingFirstFrame()) {
      if (!captureHealthy_.load() || !capturer_ || !capturer_->IsRunning()) {
        HandleDisplaySwitchFailure();
        return;
      }
      const auto activeToken = displaySwitch_.ActiveMarkerToken();
      if (activeToken && displayMarkerRelay_ && displayMarkerRelay_->LastPushedToken() == *activeToken) {
        if (displaySwitch_.OnFirstMarkedFramePushed(*activeToken, NowMs())) {
          switchingDisplayCapture_.store(false, std::memory_order_release);
          if (pendingDisplayTarget_.has_value()) {
            captureMonitor_ = pendingDisplayTarget_->monitor;
            displayCatalog_ = std::move(pendingDisplayTarget_->catalog);
            captureDisplay_ = std::move(pendingDisplayTarget_->display);
            captureDesktop_ = pendingDisplayTarget_->desktop;
            pendingDisplayTarget_.reset();
          }
          const int hostLongestEdge = static_cast<int>((std::max)(captureDisplay_.physical.width, captureDisplay_.physical.height));
          if (hostLongestEdge > 0) {
            (void)videoAdaptive_.UpdatePreferences(std::nullopt, std::nullopt, false, hostLongestEdge);
          }
          ApplyVideoSenderTarget(videoAdaptive_.CurrentTarget());
          if (input_) {
            (void)input_->switchDisplay(captureDisplay_, captureDesktop_);
            lastInputReady_ = input_->ready();
          }
          captureRecovery_.Reset(NowMs());
          SendDisplayCatalog();
          SendDisplayActive(captureDisplay_.id, *activeToken);
        }
      }
    }
    const auto action = displaySwitch_.Tick(NowMs());
    if (action == nexting::display_switch::Controller::TickAction::FirstFrameTimedOut) {
      HandleDisplaySwitchFailure();
    } else if (action == nexting::display_switch::Controller::TickAction::MarkerExpired) {
      DetachDisplayMarkerRelay(true);
      ApplyVideoSenderTarget(videoAdaptive_.CurrentTarget());
    }
  }
  Json BuildDisplayCatalog(rtc::scoped_refptr<rtc::RTCDesktopMediaList> screens, const std::string& selectedId = "", HMONITOR* outMonitor = nullptr) {
    Json result = Json::array();
    if (!screens) throw ProtocolError("capture_unavailable");
    HMONITOR resolvedMonitor = nullptr;
    for (int index = 0; index < screens->GetSourceCount(); ++index) {
      const auto source = screens->GetSource(index);
      if (!source) continue;
      const auto id = source->id().std_string();
      HMONITOR monitor = nullptr;
      RECT rect{}; DWORD flags = 0;
      // libwebrtc's pinned Windows source ID is the native HMONITOR value.
      // Never pair an unrelated first EnumDisplayMonitors result with it.
      if (!SourceMonitor(id, &monitor) || !MonitorRect(monitor, &rect, &flags)) continue;
      result.push_back({{"id", id}, {"frameX", rect.left}, {"frameY", rect.top},
        {"frameWidth", rect.right - rect.left}, {"frameHeight", rect.bottom - rect.top},
        {"pixelWidth", rect.right - rect.left}, {"pixelHeight", rect.bottom - rect.top},
        {"isMain", (flags & MONITORINFOF_PRIMARY) != 0}});
      if ((!selectedId.empty() && id == selectedId) || (selectedId.empty() && index == 0)) {
        resolvedMonitor = monitor;
      }
    }
    // In a service/session-0 desktop EnumDisplayMonitors can be unavailable,
    // while the WebRTC source itself is still capturable. Preserve source id 0
    // with virtual-desktop geometry; input remains closed until a live monitor
    // handle and interactive desktop are observed.
    if (result.empty() && screens->GetSourceCount() > 0) {
      const auto source = screens->GetSource(0);
      if (source) {
        if (!resolvedMonitor) {
          EnumDisplayMonitors(nullptr, nullptr, &FindPrimaryMonitor, reinterpret_cast<LPARAM>(&resolvedMonitor));
          if (!resolvedMonitor) EnumDisplayMonitors(nullptr, nullptr, &FindAnyMonitor, reinterpret_cast<LPARAM>(&resolvedMonitor));
        }
        const auto x = GetSystemMetrics(SM_XVIRTUALSCREEN), y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        const auto width = GetSystemMetrics(SM_CXVIRTUALSCREEN), height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if (width > 0 && height > 0) result.push_back({{"id", source->id().std_string()},
          {"frameX", x}, {"frameY", y}, {"frameWidth", width}, {"frameHeight", height},
          {"pixelWidth", width}, {"pixelHeight", height}, {"isMain", true}});
      }
    }
    if (result.empty()) throw ProtocolError("capture_unavailable");
    if (outMonitor) *outMonitor = resolvedMonitor;
    else captureMonitor_ = resolvedMonitor;
    return result;
  }
  rtc::scoped_refptr<rtc::MediaSource> SelectCaptureSource(
      rtc::scoped_refptr<rtc::RTCDesktopMediaList> screens, const std::string& preferredId) {
    if (!screens || screens->GetSourceCount() < 1) return nullptr;
    rtc::scoped_refptr<rtc::MediaSource> primary;
    rtc::scoped_refptr<rtc::MediaSource> first;
    for (int index = 0; index < screens->GetSourceCount(); ++index) {
      const auto source = screens->GetSource(index);
      if (!source) continue;
      if (!first) first = source;
      const auto id = source->id().std_string();
      if (!preferredId.empty() && id == preferredId) return source;
      HMONITOR monitor = nullptr;
      RECT rect{}; DWORD flags = 0;
      if (!primary && SourceMonitor(id, &monitor) && MonitorRect(monitor, &rect, &flags) && (flags & MONITORINFOF_PRIMARY)) {
        primary = source;
      }
    }
    return primary ? primary : first;
  }
  bool RebuildCapturer() noexcept {
    if (role_ != "host" || !factory_ || !videoSender_ || closing_) return false;
    try {
      switchingDisplayCapture_.store(false, std::memory_order_release);
      displaySwitch_.Reset();
      pendingDisplayTarget_.reset();
      DetachDisplayMarkerRelay(false);
      if (capturer_) {
        capturer_->DeRegisterDesktopCapturerObserver();
        capturer_->Stop();
      }
      if (track_) track_->RemoveRenderer(&captured_);
      capturer_ = nullptr;
      source_ = nullptr;
      track_ = nullptr;

      auto desktop = factory_->GetDesktopDevice();
      if (!desktop) return false;
      auto screens = desktop->GetDesktopMediaList(rtc::kScreen);
      if (!screens || screens->UpdateSourceList(true, false) < 1) return false;
      const auto selected = SelectCaptureSource(screens, captureDisplay_.id);
      if (!selected) return false;
      const auto selectedId = selected->id().std_string();

      HMONITOR nextMonitor = nullptr;
      Json nextCatalog = BuildDisplayCatalog(screens, selectedId, &nextMonitor);
      if (!nextMonitor) SourceMonitor(selectedId, &nextMonitor);

      RECT desktopRect{
        GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
        GetSystemMetrics(SM_XVIRTUALSCREEN) + GetSystemMetrics(SM_CXVIRTUALSCREEN),
        GetSystemMetrics(SM_YVIRTUALSCREEN) + GetSystemMetrics(SM_CYVIRTUALSCREEN)};
      RECT monitor = desktopRect;
      if (nextMonitor && !MonitorRect(nextMonitor, &monitor)) monitor = desktopRect;
      if (monitor.right <= monitor.left || monitor.bottom <= monitor.top ||
          desktopRect.right <= desktopRect.left || desktopRect.bottom <= desktopRect.top) {
        return false;
      }

      auto nextCapturer = desktop->CreateDesktopCapturer(selected, false);
      if (!nextCapturer) return false;
      nextCapturer->RegisterDesktopCapturerObserver(this);
      auto nextSource = factory_->CreateDesktopSource(nextCapturer, "desktop", constraints_);
      if (!nextSource) {
        nextCapturer->DeRegisterDesktopCapturerObserver();
        return false;
      }
      auto nextTrack = factory_->CreateVideoTrack(nextSource, "desktop-video");
      if (!nextTrack) {
        nextCapturer->DeRegisterDesktopCapturerObserver();
        return false;
      }
      const uint64_t framesBeforeStart = captured_.frames.load();
      nextTrack->AddRenderer(&captured_);
      if (!videoSender_->set_track(nextTrack)) {
        nextTrack->RemoveRenderer(&captured_);
        nextCapturer->DeRegisterDesktopCapturerObserver();
        return false;
      }
      if (nextCapturer->Start(static_cast<uint32_t>(captureFps_)) != rtc::RTCDesktopCapturer::CS_RUNNING) {
        nextTrack->RemoveRenderer(&captured_);
        nextCapturer->DeRegisterDesktopCapturerObserver();
        nextCapturer->Stop();
        return false;
      }

      capturer_ = nextCapturer;
      source_ = nextSource;
      track_ = nextTrack;
      captureHealthy_ = true;
      topologyInvalidated_ = false;
      captureStartFrames_ = framesBeforeStart;
      captureMonitor_ = nextMonitor;
      displayCatalog_ = std::move(nextCatalog);
      captureDisplay_ = {selectedId,
        {static_cast<double>(monitor.left), static_cast<double>(monitor.top),
         static_cast<double>(monitor.right - monitor.left), static_cast<double>(monitor.bottom - monitor.top)},
        static_cast<double>(monitor.right - monitor.left), static_cast<double>(monitor.bottom - monitor.top)};
      captureDesktop_ = {static_cast<double>(desktopRect.left), static_cast<double>(desktopRect.top),
        static_cast<double>(desktopRect.right - desktopRect.left), static_cast<double>(desktopRect.bottom - desktopRect.top)};

      const int hostLongestEdge = static_cast<int>((std::max)(captureDisplay_.physical.width, captureDisplay_.physical.height));
      if (hostLongestEdge > 0) {
        (void)videoAdaptive_.UpdatePreferences(std::nullopt, std::nullopt, false, hostLongestEdge);
      }
      ApplyVideoSenderTarget(videoAdaptive_.CurrentTarget());
      if (input_) {
        input_->updateTopology(captureDisplay_, captureDesktop_);
        lastInputReady_ = input_->ready();
      }
      captureRecoveryNeedsEpoch_ = true;
      SendDisplayCatalog();
      return true;
    } catch (...) {
      return false;
    }
  }
  bool TopologyChanged(bool interactive) const noexcept {
    if (!interactive) return false;
    RECT current{};
    const bool monitorPresent = captureMonitor_ ? MonitorRect(captureMonitor_, &current) : true;
    const RECT desktopRect{
      GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
      GetSystemMetrics(SM_XVIRTUALSCREEN) + GetSystemMetrics(SM_CXVIRTUALSCREEN),
      GetSystemMetrics(SM_YVIRTUALSCREEN) + GetSystemMetrics(SM_CYVIRTUALSCREEN)};
    const bool desktopValid = desktopRect.right > desktopRect.left && desktopRect.bottom > desktopRect.top;
    if (!monitorPresent || !desktopValid) return true;
    if (captureMonitor_ && (
        current.left != static_cast<LONG>(captureDisplay_.physical.x) ||
        current.top != static_cast<LONG>(captureDisplay_.physical.y) ||
        current.right - current.left != static_cast<LONG>(captureDisplay_.physical.width) ||
        current.bottom - current.top != static_cast<LONG>(captureDisplay_.physical.height))) {
      return true;
    }
    return desktopRect.left != static_cast<LONG>(captureDesktop_.x) ||
      desktopRect.top != static_cast<LONG>(captureDesktop_.y) ||
      desktopRect.right - desktopRect.left != static_cast<LONG>(captureDesktop_.width) ||
      desktopRect.bottom - desktopRect.top != static_cast<LONG>(captureDesktop_.height);
  }
  void TickCaptureHealth() {
    if (!captureStarted_ || !factory_ || !videoSender_ || closing_ || displaySwitch_.IsSwitchingFirstFrame()) return;
    const bool interactive = InteractiveDesktop();
    if (TopologyChanged(interactive)) topologyInvalidated_ = true;
    const uint64_t totalFrames = captured_.frames.load();
    const uint64_t framesSinceStart = totalFrames >= captureStartFrames_ ? (totalFrames - captureStartFrames_) : 0;
    const bool connected = peer_.handle && peer_.handle->peer_connection_state() == rtc::RTCPeerConnectionStateConnected;
    const auto action = captureRecovery_.Evaluate({
      NowMs(),
      topologyInvalidated_.load(),
      captureHealthy_.load(),
      capturer_ && capturer_->IsRunning(),
      interactive,
      connected,
      framesSinceStart,
    });
    if (action == nexting::capture_recovery::Action::Fatal) {
      throw ProtocolError("capture_unavailable");
    }
    if (action == nexting::capture_recovery::Action::Rebuild) {
      if (input_) {
        input_->setGate({});
        lastInputReady_ = input_->ready();
      }
      const bool rebuilt = RebuildCapturer();
      if (captureRecovery_.OnRebuildResult(NowMs(), rebuilt) == nexting::capture_recovery::Action::Fatal) {
        throw ProtocolError("capture_unavailable");
      }
    }
  }
  void RefreshCaptureGate() noexcept {
    if (role_ != "host" || !input_ || displaySwitch_.IsSwitchingFirstFrame()) return;
    const bool interactive = InteractiveDesktop();
    if (TopologyChanged(interactive)) topologyInvalidated_ = true;
    const uint64_t totalFrames = captured_.frames.load();
    const bool hasFreshFrame = totalFrames > captureStartFrames_;
    const bool mediaReady = captureHealthy_ && !topologyInvalidated_ && capturer_ && capturer_->IsRunning() && hasFreshFrame;
    const bool epochConsumed = input_->epochConsumed();
    if (epochConsumed && (!interactive || !mediaReady)) {
      captureRecoveryNeedsEpoch_ = true;
    }
    input_->setGate({true, inputApproved_, mediaReady, false, interactive});
    const bool ready = input_->ready();
    if (ready) {
      captureRecoveryNeedsEpoch_ = false;
    }
    if (ready != lastInputReady_) {
      lastInputReady_ = ready;
      Emit("peer.inputConfigured", nullptr, {{"inputEpoch", inputEpoch_}, {"ready", ready}});
    }
    // After a topology rebuild or transient capture/secure-desktop interruption,
    // input cannot reopen under the invalidated epoch; notify the host session
    // once per epoch once live frames and the interactive desktop are back so it
    // can advance the epoch and re-arm input cleanly.
    const bool connected = peer_.handle && peer_.handle->peer_connection_state() == rtc::RTCPeerConnectionStateConnected;
    if (captureRecoveryNeedsEpoch_ && epochConsumed && !ready && mediaReady && interactive && inputApproved_ && connected &&
        inputEpoch_ > 0 && lastRecoverySignalEpoch_ != inputEpoch_) {
      lastRecoverySignalEpoch_ = inputEpoch_;
      SendDisplayCatalog();
      Emit("peer.captureRecovered", nullptr, {
        {"inputEpoch", inputEpoch_},
        {"displayId", captureDisplay_.id},
        {"width", static_cast<int>(captureDisplay_.physical.width)},
        {"height", static_cast<int>(captureDisplay_.physical.height)},
      });
    }
  }
  std::mutex wallpaperMutex_;
  std::optional<std::string> wallpaperRequest_;
  unsigned wallpaperAttempts_ = 0;
  std::future<std::vector<std::string>> wallpaperFrames_;
  void TickWallpaper() {
    if (!wallpaperFrames_.valid()) {
      std::optional<std::string> known;
      { std::lock_guard<std::mutex> lock(wallpaperMutex_); known.swap(wallpaperRequest_); }
      if (known) wallpaperFrames_ = std::async(std::launch::async, [known = std::move(*known)] {
        try {
          auto frames = nexting::wallpaper::ReadFrames(known);
          if (known.empty() && frames.empty()) std::fputs("wallpaper source unavailable or encode failed\n", stderr);
          return frames;
        } catch (...) {
          std::fputs("wallpaper read failed\n", stderr);
          return std::vector<std::string>{};
        }
      });
    }
    if (!wallpaperFrames_.valid() || wallpaperFrames_.wait_for(std::chrono::seconds(0)) != std::future_status::ready) return;
    for (const auto& frame : wallpaperFrames_.get()) {
      if (!peer_.SendChannel(nexting::wallpaper::kLabel, frame)) {
        std::fputs("wallpaper send failed\n", stderr);
        break;
      }
    }
  }
  void OnInputMessage(std::string_view label, std::string_view data, bool binary) noexcept {
    if (label == nexting::wallpaper::kLabel) {
      if (data.size() > 100) return;
      try {
        const auto request = Json::parse(data);
        auto known = request.at("known").get<std::string>();
        if (!known.empty() && (known.size() != 64 || known.find_first_not_of("0123456789abcdef") != std::string::npos)) return;
        std::lock_guard<std::mutex> lock(wallpaperMutex_);
        if (wallpaperAttempts_ < 3 && !wallpaperRequest_) {
          ++wallpaperAttempts_;
          wallpaperRequest_ = std::move(known);
        }
      } catch (...) {}
      return;
    }
    if (label == nexting::clipboard::kChannelLabel) { QueueClipboardFrame(data); return; }
    if (label == nexting::file_channel::kLabel) { QueueFileFrame(data); return; }
    if (label == nexting::virtual_mic::kChannelLabel) {
      QueueMicFrame(data);
      return;
    }
    if ((label == "control" || label == "motion") && nexting::video_adaptive::IsFeedbackFrame(data)) {
      if (const auto parsed = nexting::video_adaptive::ParseFeedbackReport(data)) {
        std::lock_guard<std::mutex> lock(feedbackMutex_);
        if (!pendingFeedback_ || parsed->sequence > pendingFeedback_->sequence) {
          pendingFeedback_ = *parsed;
        }
      }
      return;
    }
    if (label == "control" && role_ == "host" && !terminalOnly_ && !fileOnly_ && !micOnly_) {
      const auto ds = nexting::display_switch::ParseControlMessage(data);
      if (ds.kind == nexting::display_switch::MessageKind::DisplaySelect) {
        std::lock_guard<std::mutex> lock(displaySwitchInboxMutex_);
        pendingDisplaySelect_ = ds;
        return;
      }
      if (ds.kind == nexting::display_switch::MessageKind::DisplayPresented) {
        if (input_ && input_->acceptsControl(ds.epoch, ds.generation)) {
          std::lock_guard<std::mutex> lock(displaySwitchInboxMutex_);
          if (pendingDisplayPresented_.size() < 16) {
            pendingDisplayPresented_.push_back(ds.frameMarkerToken);
          }
        }
        return;
      }
      if (ds.kind == nexting::display_switch::MessageKind::Invalid) {
        return;
      }
    }
    if (input_) (void)input_->message(label, data, binary);
  }
  void QueueFileFrame(std::string_view data) noexcept {
    if (!fileRequested_ || !nexting::file_channel::IsValidFileFrame(data)) return;
    try {
      std::lock_guard<std::mutex> lock(fileInboxMutex_);
      if (fileInbox_.size() >= nexting::file_channel::kInboxMaxFrames ||
          fileInboxBytes_ + data.size() > nexting::file_channel::kInboxMaxBytes) {
        fileInboxFailed_ = true;
        return;
      }
      fileInbox_.emplace_back(data);
      fileInboxBytes_ += data.size();
    } catch (...) { fileInboxFailed_ = true; }
  }
  void SendFileFrame(const Json& message) {
    if (!fileRequested_ || role_ != "host") Invalid();
    Keys(message, {"base64"});
    const auto encoded = Text(message, "base64", nexting::file_channel::kMaxBase64Bytes);
    std::string decoded;
    if (!nexting::file_channel::Base64Decode(encoded, decoded) ||
        !nexting::file_channel::IsValidFileFrame(decoded)) Invalid();
    if (!peer_.Buffered(nexting::file_channel::kLabel)) {
      EmitFileFlow(0, fileOutBytes_, true);
      return;
    }
    if (fileOutQueue_.size() >= nexting::file_channel::kOutboxHardFrames ||
        fileOutBytes_ + decoded.size() > nexting::file_channel::kOutboxHardBytes) {
      throw ProtocolError("file_backpressure");
    }
    fileOutBytes_ += decoded.size();
    fileOutQueue_.push_back(std::move(decoded));
    DrainFile();
  }
  void EmitFileFlow(uint64_t bufferedAmount, size_t queuedBytes, bool paused) {
    if (paused == fileFlowPaused_) return;
    fileFlowPaused_ = paused;
    Emit("peer.fileFlow", nullptr, {
      {"bufferedAmount", bufferedAmount},
      {"queuedBytes", queuedBytes},
      {"paused", paused},
    });
  }
  void DrainFile() {
    if (!fileRequested_) return;
    const auto bufferedNow = peer_.Buffered(nexting::file_channel::kLabel);
    if (!bufferedNow) {
      fileOutQueue_.clear();
      fileOutBytes_ = 0;
      return;
    }
    // In a screen session, file transfer yields whenever control input is congested.
    const auto ctrlBuffered = fileOnly_ ? std::nullopt : peer_.Buffered("control");
    const bool controlBusy = ctrlBuffered && *ctrlBuffered > nexting::file_channel::kControlPriorityLimitBytes;
    if (!controlBusy) {
      for (int batch = 0; batch < 16 && !fileOutQueue_.empty(); ++batch) {
        const auto buffered = peer_.Buffered(nexting::file_channel::kLabel);
        if (!buffered || *buffered > nexting::file_channel::kSctpHighWaterBytes) break;
        const auto& front = fileOutQueue_.front();
        if (!peer_.SendChannel(nexting::file_channel::kLabel, front, true)) break;
        fileOutBytes_ -= front.size();
        fileOutQueue_.pop_front();
      }
    }
    const auto after = peer_.Buffered(nexting::file_channel::kLabel).value_or(0);
    const bool pause = controlBusy || nexting::file_channel::ShouldPauseFileFlow(after, fileOutBytes_, fileFlowPaused_);
    EmitFileFlow(after, fileOutBytes_, pause);
  }
  void TickFile() {
    if (!fileRequested_) return;
    if (fileInboxFailed_) throw ProtocolError("file_protocol");
    const bool isOpen = fileChannelOpen_.load();
    if (!fileChannelEmitted_.has_value() || *fileChannelEmitted_ != isOpen) {
      if (isOpen || fileChannelEmitted_.has_value()) {
        fileChannelEmitted_ = isOpen;
        if (!isOpen) {
          fileOutQueue_.clear();
          fileOutBytes_ = 0;
          fileFlowPaused_ = false;
        }
        Emit("peer.fileChannel", nullptr, {{"state", isOpen ? "open" : "closed"}});
      }
    }
    DrainFile();
    std::deque<std::string> batch;
    {
      std::lock_guard<std::mutex> lock(fileInboxMutex_);
      for (int i = 0; i < 32 && !fileInbox_.empty(); ++i) {
        fileInboxBytes_ -= fileInbox_.front().size();
        batch.push_back(std::move(fileInbox_.front()));
        fileInbox_.pop_front();
      }
    }
    for (const auto& frame : batch) {
      Emit("peer.fileFrame", nullptr, {{"base64", nexting::file_channel::Base64Encode(frame)}});
    }
  }
  // WebRTC thread: bounded hand-off to the main loop. Overflow drops frames;
  // the sender then sees a rejected/timed-out transfer, never a stalled worker.
  void QueueClipboardFrame(std::string_view data) noexcept {
    if (!clipboardRequested_ || data.size() > nexting::clipboard::kMaxFrameBytes) return;
    try {
      std::lock_guard<std::mutex> lock(clipboardInboxMutex_);
      if (clipboardInbox_.size() >= 512 || clipboardInboxBytes_ + data.size() > 16777216) return;
      clipboardInbox_.emplace_back(data);
      clipboardInboxBytes_ += data.size();
    } catch (...) { }
  }
  void StartClipboard() {
    clipboardWatcher_ = std::make_unique<nexting::clipboard::win32::Watcher>();
    std::optional<std::string> baseline;
    if (!clipboardWatcher_->Start(baseline)) { clipboardWatcher_.reset(); return; }  // Reported as unavailable.
    // Ordered and reliable, next to control (0) and motion (1). Old controllers close it.
    rtc::RTCDataChannelInit init; init.id = 3;
    peer_.AddChannel(peer_.handle->CreateDataChannel(nexting::clipboard::kChannelLabel, &init));
    clipboard_ = std::make_unique<nexting::clipboard::Session>(nexting::clipboard::Session::Role::Host, true);
    clipboard_->SetBaseline(std::move(baseline));
    clipboard_->Start();
  }
  void TickClipboard() {
    if (!clipboard_ || !clipboardWatcher_) return;
    using nexting::clipboard::win32::Snapshot;
    const auto now = NowMs();
    std::deque<std::string> inbox;
    { std::lock_guard<std::mutex> lock(clipboardInboxMutex_); inbox.swap(clipboardInbox_); clipboardInboxBytes_ = 0; }
    for (const auto& raw : inbox) {
      auto apply = clipboard_->Receive(raw);
      if (!apply) continue;
      const auto changeId = apply->changeId;
      const auto size = apply->content.data.size();
      if (!clipboardWatcher_->Write(changeId, std::move(apply->content))) clipboard_->ApplyFinished(changeId, size, false, "write_failed");
    }
    for (const auto& result : clipboardWatcher_->TakeResults()) clipboard_->ApplyFinished(result.changeId, result.byteCount, result.applied, result.reason);
    if (auto change = clipboardWatcher_->TakeChange()) {
      if (change->kind == Snapshot::Kind::Content) clipboard_->LocalChanged(std::move(change->content), now);
      else if (change->kind == Snapshot::Kind::TooLarge) clipboard_->LocalSkipped(change->type, change->byteCount, std::nullopt);
    }
    clipboard_->Tick(now);
    // Clipboard never preempts control input: send only while the channel drains.
    for (int i = 0; i < 16 && clipboard_->HasOutgoing(); ++i) {
      const auto buffered = peer_.Buffered(nexting::clipboard::kChannelLabel);
      if (!buffered || *buffered > 262144) break;
      const auto frame = clipboard_->NextFrame(now);
      if (!frame || !peer_.SendChannel(nexting::clipboard::kChannelLabel, *frame)) break;
    }
  }
  // Content-free evidence: availability and counters only, emitted on change.
  void EmitClipboard() {
    if (!clipboardRequested_) return;
    const std::string state = clipboard_ ? clipboard_->State() : "unavailable";
    const auto counters = clipboard_ ? clipboard_->counters() : nexting::clipboard::Counters{};
    if (state == clipboardStateEmitted_ && counters == clipboardEmitted_) return;
    clipboardStateEmitted_ = state; clipboardEmitted_ = counters;
    Emit("peer.clipboard", nullptr, {{"state", state}, {"sent", counters.sent}, {"sentBytes", counters.sentBytes},
      {"received", counters.received}, {"receivedBytes", counters.receivedBytes}, {"rejected", counters.rejected},
      {"skipped", counters.skipped}, {"failed", counters.failed}});
  }
  void ApplyVideoSenderTarget(const nexting::video_adaptive::SenderTarget& target) noexcept {
    if (!videoSender_) return;
    try {
      auto params = videoSender_->parameters();
      if (!params) return;
      auto encodings = params->encodings();
      if (encodings.size() > 0 && encodings[0]) {
        encodings[0]->set_max_bitrate_bps(target.maxBitrateBps);
        encodings[0]->set_min_bitrate_bps(target.minBitrateBps);
        encodings[0]->set_max_framerate(static_cast<double>(target.targetFps));
        // Keep 1:1 scale while a display-switch pixel marker is active so
        // downscaling never distorts the 8x8/4x4 marker cells.
        const double scale = displaySwitch_.IsMarkerActive() ? 1.0 : target.scaleResolutionDownBy;
        encodings[0]->set_scale_resolution_down_by(scale);
        encodings[0]->set_bitrate_priority(2.0);
        encodings[0]->set_network_priority(rtc::RTCPriority::kHigh);
        params->set_encodings(encodings);
      }
      params->SetDegradationPreference(rtc::RTCDegradationPreference::MAINTAIN_FRAMERATE_AND_RESOLUTION);
      (void)videoSender_->set_parameters(params);
    } catch (...) { }
  }
  void DrainReceiverFeedback() noexcept {
    if (role_ != "host" || !videoSender_) return;
    std::optional<nexting::video_adaptive::ReceiverFeedback> incoming;
    {
      std::lock_guard<std::mutex> lock(feedbackMutex_);
      incoming.swap(pendingFeedback_);
    }
    if (!incoming || incoming->sequence <= lastFeedbackSequence_) return;
    lastFeedbackSequence_ = incoming->sequence;
    lastFeedbackMs_ = NowMs();
    if (incoming->playoutPressure == nexting::video_adaptive::Pressure::Limited) playoutLimited_ = true;
    else if (incoming->playoutPressure == nexting::video_adaptive::Pressure::Normal) playoutLimited_ = false;
    if (incoming->decodePressure == nexting::video_adaptive::Pressure::Limited) decodeLimited_ = true;
    else if (incoming->decodePressure == nexting::video_adaptive::Pressure::Normal) decodeLimited_ = false;
    remoteThermalLimited_ = incoming->thermalLimited;
    if (incoming->qualityPreset.has_value() || incoming->viewportLongestEdge.has_value()) {
      const int hostEdge = static_cast<int>((std::max)(captureDisplay_.physical.width, captureDisplay_.physical.height));
      const auto updated = videoAdaptive_.UpdatePreferences(
          incoming->qualityPreset,
          incoming->viewportLongestEdge,
          incoming->viewportLongestEdge.has_value(),
          hostEdge > 0 ? std::optional<int>(hostEdge) : std::nullopt);
      if (updated.changed) ApplyVideoSenderTarget(updated);
    }
  }
  void OnInputChannel(std::string_view label, bool open) noexcept {
    if (label == nexting::file_channel::kLabel) {
      fileChannelOpen_.store(open);
      return;
    }
    if (label == nexting::virtual_mic::kChannelLabel) {
      micChannelOpen_.store(open);
      return;
    }
    if (input_ && (label == "control" || label == "motion")) input_->channelState(label, open);
    if (open && label == "control") {
      SendDisplayCatalog();
      if (role_ == "host" && !terminalOnly_ && !fileOnly_) {
        (void)peer_.SendChannel("control", nexting::video_adaptive::EncodeFeedbackRequest(true), true);
      }
    }
  }
  void OnPeerState(rtc::RTCPeerConnectionState state) noexcept {
    if (terminalOnly_ && (state == rtc::RTCPeerConnectionStateDisconnected || state == rtc::RTCPeerConnectionStateFailed || state == rtc::RTCPeerConnectionStateClosed)) { passwordCancelled_ = true; terminalTransportLost_ = true; }
    if (micRequested_ && (state == rtc::RTCPeerConnectionStateDisconnected ||
                          state == rtc::RTCPeerConnectionStateFailed ||
                          state == rtc::RTCPeerConnectionStateClosed)) {
      micTransportLost_.store(true);
    }
    if (input_ && (state == rtc::RTCPeerConnectionStateDisconnected || state == rtc::RTCPeerConnectionStateFailed || state == rtc::RTCPeerConnectionStateClosed)) input_->peerLost();
  }
  void OnStart(rtc::scoped_refptr<rtc::RTCDesktopCapturer> capturer) override {
    if (capturer_ && capturer != capturer_) return;
    captureHealthy_ = true;
  }
  void OnPaused(rtc::scoped_refptr<rtc::RTCDesktopCapturer> capturer) override {
    if (capturer_ && capturer != capturer_) return;
    captureHealthy_ = false;
    if (switchingDisplayCapture_.load(std::memory_order_acquire)) return;
    captureRecoveryNeedsEpoch_ = true;
    if (input_) input_->setGate({});
  }
  void OnStop(rtc::scoped_refptr<rtc::RTCDesktopCapturer> capturer) override {
    if (capturer_ && capturer != capturer_) return;
    captureHealthy_ = false;
    if (switchingDisplayCapture_.load(std::memory_order_acquire)) return;
    captureRecoveryNeedsEpoch_ = true;
    if (input_) input_->setGate({});
  }
  void OnError(rtc::scoped_refptr<rtc::RTCDesktopCapturer> capturer) override {
    if (capturer_ && capturer != capturer_) return;
    captureHealthy_ = false;
    if (switchingDisplayCapture_.load(std::memory_order_acquire)) return;
    captureRecoveryNeedsEpoch_ = true;
    if (input_) input_->setGate({});
  }
  rtc::RTCConfiguration Configuration(const Json& message) {
    rtc::RTCConfiguration config;
    const auto purpose = message.value("purpose", "");
    const bool dataOnly = purpose == "terminal" || purpose == "files";
    const bool micOnly = purpose == "mic";
    const bool hostMic = message.value("role", "") == "host" &&
                         (micOnly || message.value("mic", false));
    config.offer_to_receive_audio =
        (!dataOnly && message.value("role", "") == "controller") || hostMic;
    config.offer_to_receive_video = !dataOnly && !micOnly;
    config.screencast_min_bitrate = 300;
    if (!message.contains("iceServers") || !message["iceServers"].is_array() || message["iceServers"].size() > 8) Invalid();
    size_t total = 0;
    for (const auto& server : message["iceServers"]) {
      if (!server.is_object() || !server.contains("urls") || !server["urls"].is_array() || server["urls"].empty()) Invalid();
      for (auto it = server.begin(); it != server.end(); ++it) if (it.key() != "urls" && it.key() != "username" && it.key() != "credential") Invalid();
      const auto username = server.contains("username") ? Text(server, "username", 512, true) : "";
      const auto credential = server.contains("credential") ? Text(server, "credential", 2048, true) : "";
      for (const auto& url : server["urls"]) {
        if (++total > 8 || !url.is_string()) Invalid();
        const auto uri = url.get<std::string>();
        ValidateIceUri(uri, username, credential);
        config.ice_servers[total - 1] = {uri, username, credential};
      }
    }
    return config;
  }
  void OnTerminalMessage(std::string_view channel, std::string_view data, bool binary) noexcept {
    try {
      if (!binary || (channel != nexting::terminal::kControl && channel != nexting::terminal::kOutput) || data.size() > 16384) { terminalInboxFailed_=true; return; }
      std::lock_guard<std::mutex> lock(terminalInboxMutex_);
      if (!nexting::terminal::QueueFits(terminalInboxBytes_,terminalInbox_.size(),data.size(),nexting::terminal::kTerminalInboxBytes,nexting::terminal::kTerminalInboxFrames)) { terminalInboxFailed_=true; return; }
      terminalInboxBytes_+=data.size();terminalInbox_.emplace_back(channel,data);
    } catch (...) { terminalInboxFailed_=true; }
  }
  void SendTerminal(std::string_view channel,const std::string& frame) {
    using namespace nexting::terminal;
    if(!peer_.Buffered(channel))throw ProtocolError("terminal_channel_closed");
    auto& queue=channel==kControl?terminalControlQueue_:terminalOutputQueue_;
    auto& bytes=channel==kControl?terminalControlBytes_:terminalOutputBytes_;
    // 8MiB snapshot + 1MiB delta, with at most an equally-sized bounded
    // framing/header allowance. Control has its own reserved 64KiB budget.
    const size_t limit=channel==kControl?65536:kTerminalWireBytes;
    if(!QueueFits(bytes,queue.size(),frame.size(),limit,kTerminalFrames))throw ProtocolError("terminal_backpressure");
    bytes+=frame.size();queue.push_back(frame);
  }
  void DrainTerminal() {
    using namespace nexting::terminal;
    for(const auto* label:{kControl,kOutput}) {
      auto& queue=std::string_view(label)==kControl?terminalControlQueue_:terminalOutputQueue_;
      auto& bytes=std::string_view(label)==kControl?terminalControlBytes_:terminalOutputBytes_;
      for(int batch=0;batch<16&&!queue.empty();batch++){
        const auto buffered=peer_.Buffered(label);if(!buffered||*buffered+queue.front().size()>262144)break;
        if(!peer_.SendChannel(label,queue.front(),true))throw ProtocolError("terminal_backpressure");
        bytes-=queue.front().size();Wipe(queue.front());queue.pop_front();
      }
    }
  }
  void ValidateTerminalContext(const Json& value) {
    nexting::terminal::Check(value.is_object() && value.size()==8);
    for (const auto* key : {"accountId","controllerId","hostId","transportId","managerEpoch","scope","policyVersion","stopGeneration"}) nexting::terminal::Check(value.contains(key)&&value[key].is_string());
    nexting::terminal::Check(value["accountId"]==identity_.account && value["hostId"]==terminalHost_ && value["transportId"]==identity_.session && value["scope"]=="terminal");
    Json hello={{"v",1},{"type","hello"},{"requestId","context"},{"capabilities",Json::array()}};
    for (const auto* key : {"hostId","transportId","managerEpoch","policyVersion","stopGeneration"}) hello[key]=value[key];
    nexting::terminal::Validate(hello);
  }
  void TerminalCommand(const std::string& type,const Json& message) {
    using namespace nexting::terminal;
    if (!terminalOnly_) Invalid();
    if (type=="peer.terminalAdmission") {
      Keys(message,{"ticket","context"});if(role_!="controller"||admissionSeen_)Invalid();
      ValidateTerminalContext(message.at("context"));terminalContext_=message.at("context");
      const auto ticket=Text(message,"ticket",4096);Json header={{"v",1},{"type","terminalAdmission"},{"requestId",currentRequest},{"transportId",identity_.session},{"hostId",terminalHost_},{"ticket",ticket}};
      admissionSeen_=true;admissionRequest_=currentRequest;SendTerminal(kControl,Encode(header));
      Emit("peer.terminalAccepted",currentRequest);
    } else if (type=="peer.terminalAdmit") {
      Keys(message,{"context","admissionRequestId"});if(role_!="host"||!admissionSeen_||terminalAdmitted_||Text(message,"admissionRequestId",128)!=admissionRequest_)Invalid();
      ValidateTerminalContext(message.at("context"));terminalContext_=message.at("context");terminalAdmitted_=true;
      Json hello={{"v",1},{"type","hello"},{"requestId",admissionRequest_},{"capabilities",Json::array({"terminal.pty.v1","session.terminalOnly.v1","terminal.snapshot.xterm.v1"})}};
      for(const auto* key:{"hostId","transportId","managerEpoch","policyVersion","stopGeneration"})hello[key]=terminalContext_[key];
      SendTerminal(kControl,Encode(hello));Emit("peer.terminalAccepted",currentRequest);
    } else if (type=="peer.terminalFrame") {
      Keys(message,{"channel","hex"});if(!terminalAdmitted_)Invalid();const auto channel=Text(message,"channel",32);auto bytes=Unhex(Text(message,"hex",32768));auto frame=Decode(bytes,channel);const auto kind=frame.header["type"].get<std::string>();
      Check(kind!="nativeAuthSubmit"&&kind!="terminalAdmission");Context(frame.header,terminalContext_);
      Check(kind=="hello"||kind=="error"||ControllerType(kind)==(role_=="controller"));
      if(kind=="authChallenge") {if(role_!="host"||!terminalOs_)Invalid();challengeOs_=terminalOs_->refresh();Check(challengeOs_.available&&challengeOs_.lock!="unknown"&&challengeOs_.epoch==lastOsEpoch_);terminalChallenge_=frame.header;}
      if(kind=="accessSuspended"||kind=="authResult")terminalChallenge_=Json();
      if(kind=="accessSuspended"){for(auto& queued:terminalOutputQueue_)Wipe(queued);terminalOutputQueue_.clear();terminalOutputBytes_=0;}
      SendTerminal(channel,bytes);Emit("peer.terminalAccepted",currentRequest);
    } else if (type=="peer.terminalChallenge") {
      Keys(message,{"challengeId"});if(role_!="controller"||!terminalAdmitted_||terminalChallenge_.is_null()||Text(message,"challengeId",128)!=terminalChallenge_["challengeId"]||passwordFuture_.valid())Invalid();
      promptChallenge_=terminalChallenge_;passwordCancelled_=false;passwordFuture_=std::async(std::launch::async,[this]{return PromptPassword(passwordCancelled_);});Emit("peer.terminalAccepted",currentRequest);
    } else Invalid();
  }
  void TickTerminal() {
    using namespace nexting::terminal;
    if(terminalInboxFailed_)throw ProtocolError("terminal_protocol");
    DrainTerminal();
    const bool channelsReady=peer_.Buffered(kControl).has_value()&&peer_.Buffered(kOutput).has_value();
    if(terminalChannelsReady_&&!channelsReady)throw ProtocolError("terminal_channel_closed");
    if(channelsReady!=terminalChannelsReady_){terminalChannelsReady_=channelsReady;Emit("peer.terminalChannels",nullptr,{{"ready",channelsReady}});}
    if(terminalTransportLost_) throw ProtocolError("terminal_disconnected");
    if(terminalOs_ && NowMs()>=nextOs_) {
      const auto observed=terminalOs_->refresh();const bool transition=lastOsEpoch_!=observed.epoch;lastOsEpoch_=observed.epoch;nextOs_=NowMs()+250;
      if(transition)terminalChallenge_=Json();

    }
    std::deque<std::pair<std::string,std::string>> inbox;
    {std::lock_guard<std::mutex> lock(terminalInboxMutex_);inbox.swap(terminalInbox_);terminalInboxBytes_=0;}
    for(auto& item:inbox) {
      WipeOnExit wipe{item.second};
      auto frame=Decode(item.second,item.first);const auto kind=frame.header["type"].get<std::string>();
      if(kind=="terminalAdmission") {
        Check(role_=="host"&&!admissionSeen_&&frame.header["hostId"]==terminalHost_&&frame.header["transportId"]==identity_.session);
        admissionSeen_=true;admissionRequest_=frame.header["requestId"].get<std::string>();
        Emit("peer.terminalAdmission",nullptr,{{"admissionRequestId",admissionRequest_},{"hostId",terminalHost_},{"transportId",identity_.session},{"ticket",frame.header["ticket"]}});
        auto& ticket=frame.header["ticket"].get_ref<std::string&>();SecureZeroMemory(ticket.data(),ticket.size());SecureZeroMemory(item.second.data(),item.second.size());continue;
      }
      if(!terminalAdmitted_){Check(role_=="controller"&&admissionSeen_&&kind=="hello"&&frame.header["requestId"]==admissionRequest_);Context(frame.header,terminalContext_);terminalAdmitted_=true;Emit("peer.terminalAdmitted",nullptr,{{"context",terminalContext_}});}
      Context(frame.header,terminalContext_);Check(kind=="hello"||kind=="error"||ControllerType(kind)==(role_=="host"));
      if(kind=="nativeAuthSubmit") {
        Check(role_=="host"&&terminalOs_&&!terminalChallenge_.is_null()&&frame.header["challengeId"]==terminalChallenge_["challengeId"]&&frame.header["lockEpoch"]==terminalChallenge_["lockEpoch"]);
        const auto challenge=terminalChallenge_;terminalChallenge_=Json();auto before=terminalOs_->refresh();std::string outcome="invalid";
        if(NowMs()>=nextPasswordAttempt_&&before.epoch==challengeOs_.epoch&&before.owner==challengeOs_.owner&&before.session==challengeOs_.session){nextPasswordAttempt_=NowMs()+1000;outcome=VerifyPassword(frame.payload,before);const auto after=terminalOs_->refresh();if(after.epoch!=before.epoch||after.owner!=before.owner||after.session!=before.session)outcome="invalid";}
        SecureZeroMemory(frame.payload.data(),frame.payload.size());SecureZeroMemory(item.second.data(),item.second.size());
        Emit("peer.terminalAuthResult",nullptr,{{"challengeId",challenge["challengeId"]},{"outcome",outcome}});continue;
      }
      if(kind=="authChallenge")terminalChallenge_=frame.header;
      if(kind=="accessSuspended"||kind=="authResult"){passwordCancelled_=true;terminalChallenge_=Json();}
      Emit("peer.terminalFrame",nullptr,{{"channel",item.first},{"hex",Hex(item.second)}});
    }
    if(passwordFuture_.valid()&&passwordFuture_.wait_for(std::chrono::milliseconds(0))==std::future_status::ready){auto secret=passwordFuture_.get();
      if(!terminalChallenge_.is_null()&&terminalChallenge_==promptChallenge_&&terminalAdmitted_&&!passwordCancelled_){auto header=promptChallenge_;header["type"]=secret.bytes.empty()?"authCancel":"nativeAuthSubmit";header.erase("expiresAt");header.erase("purpose");header.erase("ptyId");header.erase("expectedAttachEpoch");if(secret.bytes.empty())header.erase("lockEpoch");auto encoded=Encode(header,secret.bytes);WipeOnExit wipe{encoded};SendTerminal(kControl,encoded);SecureZeroMemory(encoded.data(),encoded.size());}terminalChallenge_=Json();
    }
  }
  void PrepareRuntime() {
    if (factoryInitialized_) return;
    WSADATA sockets{};
    sockets_ = WSAStartup(MAKEWORD(2, 2), &sockets) == 0;
    if (!sockets_) throw ProtocolError("native_initialize_failed");
    initialized_ = rtc::LibWebRTC::Initialize();
    if (!initialized_) throw ProtocolError("native_initialize_failed");
    factory_ = rtc::LibWebRTC::CreateRTCPeerConnectionFactoryWithoutAudioDevices();
    if (!factory_) throw ProtocolError("native_initialize_failed");
    factoryInitialized_ = factory_->Initialize();
    if (!factoryInitialized_) throw ProtocolError("native_initialize_failed");
  }
  void Create(const Json& message, Identity identity) {
    Keys(message,
         {"role", "iceServers", "capture", "input", "audio", "clipboard",
          "file", "mic", "autoSwitchDefaultInput", "purpose", "hostId"});
    if (message.contains("purpose")) {
      const auto purpose = Text(message, "purpose", 16);
      if (purpose == "terminal") terminalOnly_ = true;
      else if (purpose == "files") fileOnly_ = true;
      else if (purpose == "mic")
        micOnly_ = true;
      else Invalid();
    }
    if (terminalOnly_) {
      output_.EnableTerminal();
      terminalHost_ = Text(message,"hostId",128);
      if (!std::regex_match(terminalHost_, std::regex("^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$"))) Invalid();
      for (const auto *field : {"capture", "input", "audio", "clipboard",
                                "file", "mic", "autoSwitchDefaultInput"})
        if (message.contains(field))
          Invalid();
      peer_.terminalOnly = true;
    } else if (fileOnly_) {
      if (message.contains("hostId")) Invalid();
      for (const auto *field : {"capture", "input", "audio", "clipboard",
                                "file", "mic", "autoSwitchDefaultInput"})
        if (message.contains(field))
          Invalid();
      peer_.fileOnly = true;
      fileRequested_ = true;
      output_.EnableFile();
      if (inputPipe_) inputPipe_->EnableFile();
    } else if (micOnly_) {
      if (message.contains("hostId"))
        Invalid();
      for (const auto *field : {"capture", "audio", "clipboard", "file"})
        if (message.contains(field))
          Invalid();
      peer_.micOnly = true;
      micRequested_ = true;
    } else if (message.contains("hostId"))
      Invalid();
    const auto role = Text(message, "role", 16);
    if (role != "host" && role != "controller") Invalid();
    if ((fileOnly_ || micOnly_) && role != "host")
      Invalid();
    if (message.contains("audio") && (role != "host" || !message["audio"].is_boolean())) Invalid();
    if (message.contains("clipboard") && (role != "host" || !message["clipboard"].is_boolean())) Invalid();
    if (message.contains("file") && (role != "host" || !message["file"].is_boolean())) Invalid();
    if (message.contains("mic") &&
        (role != "host" || !message["mic"].is_boolean()))
      Invalid();
    if (message.contains("autoSwitchDefaultInput") &&
        (role != "host" || !message["autoSwitchDefaultInput"].is_boolean()))
      Invalid();
    audioRequested_ = message.value("audio", false);
    clipboardRequested_ = message.value("clipboard", false);
    if (!micOnly_) {
      micRequested_ = message.value("mic", false);
    }
    micAutoSwitch_ = message.contains("autoSwitchDefaultInput")
                         ? message["autoSwitchDefaultInput"].get<bool>()
                         : nexting::virtual_mic::ReadAutoSwitchConfig();
    if (!fileOnly_) {
      fileRequested_ = message.value("file", false);
      if (fileRequested_) {
        output_.EnableFile();
        if (inputPipe_) inputPipe_->EnableFile();
      }
    }
    int fps = 0;
    if (role == "host" && !terminalOnly_ && !fileOnly_ && !micOnly_) {
      if (!message.contains("capture") || !message["capture"].is_object()) Invalid();
      const auto& cap = message["capture"];
      for (auto it = cap.begin(); it != cap.end(); ++it) {
        if (it.key() != "fps" && it.key() != "qualityPreset" && it.key() != "viewportLongestEdge" &&
            it.key() != "startAfterOffer") Invalid();
      }
      fps = Integer(cap, "fps", 1, 60);
      if (cap.contains("startAfterOffer") && !cap["startAfterOffer"].is_boolean()) Invalid();
      startCaptureAfterOffer_ = cap.value("startAfterOffer", false);
      if (cap.contains("qualityPreset")) {
        const auto parsedPreset = nexting::video_adaptive::ParsePreset(Text(cap, "qualityPreset", 32));
        if (!parsedPreset) Invalid();
        initialQualityPreset_ = *parsedPreset;
      }
      if (cap.contains("viewportLongestEdge")) {
        initialViewportLongestEdge_ = Integer(
            cap, "viewportLongestEdge",
            nexting::video_adaptive::kMinWireViewportEdge,
            nexting::video_adaptive::kMaxWireViewportEdge);
      }
    } else if (message.contains("capture"))
      Invalid();
    const auto rtcConfig = Configuration(message);
    identity_ = std::move(identity); role_ = role; bound_ = true;
    peer_.SetDataHandler(
        [this](std::string_view label, std::string_view data, bool binary) {
          if (terminalOnly_)
            OnTerminalMessage(label, data, binary);
          else if (fileOnly_) {
            if (label == nexting::file_channel::kLabel)
              QueueFileFrame(data);
          } else if (micOnly_) {
            if (label == nexting::virtual_mic::kChannelLabel)
              QueueMicFrame(data);
          } else
            OnInputMessage(label, data, binary);
        });
    peer_.SetChannelHandler([this](std::string_view label, bool open) { OnInputChannel(label, open); });
    peer_.SetStateHandler([this](rtc::RTCPeerConnectionState state) { OnPeerState(state); });
    if (role_ == "host" && message.contains("input")) InputRequest(message.at("input"));
    PrepareRuntime();
    constraints_ = rtc::RTCMediaConstraints::Create();
    peer_.handle = factory_->Create(rtcConfig, constraints_);
    if (!peer_.handle) throw ProtocolError("native_initialize_failed");
    peer_.handle->RegisterRTCPeerConnectionObserver(&peer_);
    captureFps_ = fps;
    // The pinned factory returns a wrapper even when its native initialization
    // failed. CreateOffer checks that native pointer and reports failure safely;
    // state/track APIs do not. Probe asynchronously before calling those APIs.
    // This throwaway offer is never applied or signaled.
    auto promise = std::make_shared<std::promise<Completion>>();
    operation_ = std::make_unique<Operation>();
    operation_->request = currentRequest; operation_->stage = "initialize";
    operation_->deadline = Clock::now() + kOperationTimeout;
    operation_->future = promise->get_future();
    peer_.handle->CreateOffer(
      [promise](rtc::string, rtc::string) { promise->set_value({true, {}}); },
      [promise](const char*) { promise->set_value({false, {}}); }, constraints_);
  }
  void StartDisplayCapture() {
    captureStartFrames_ = captured_.frames.load();
    if (capturer_->Start(static_cast<uint32_t>(captureFps_)) != rtc::RTCDesktopCapturer::CS_RUNNING)
      throw ProtocolError("capture_unavailable");
    captureStarted_ = true;
    captureRecovery_.Reset(NowMs());
  }
  void FinishCreate() {
    if (terminalOnly_) {
      if (role_ == "host") {
        terminalOs_ = std::make_unique<nexting::terminal::OsMonitor>();
        rtc::RTCDataChannelInit control;
        rtc::RTCDataChannelInit output;
        peer_.AddChannel(peer_.handle->CreateDataChannel(nexting::terminal::kControl,&control));
        peer_.AddChannel(peer_.handle->CreateDataChannel(nexting::terminal::kOutput,&output));
      }
      peerInitialized_=true;
      Emit("peer.created",currentRequest,{{"transportReady",false},{"purpose","terminal"}});
      return;
    }
    if (fileOnly_) {
      // Data-only file session: never initialize capture, audio, input, clipboard, or wallpaper.
      rtc::RTCDataChannelInit file; file.id = 0; file.ordered = true; file.reliable = true;
      peer_.AddChannel(peer_.handle->CreateDataChannel(nexting::file_channel::kLabel, &file));
      peerInitialized_ = true;
      Emit("peer.created", currentRequest, {{"transportReady", false}, {"purpose", "files"}});
      return;
    }
    if (micOnly_) {
      // Standalone remote virtual mic session: no desktop capturer, video,
      // clipboard, or file channel.
      StartVirtualMic();
      peerInitialized_ = true;
      Emit("peer.created", currentRequest,
           {{"transportReady", false}, {"purpose", "mic"}});
      return;
    }
    if (role_ == "host") {
      if (!SetPerMonitorDpiAwareness()) throw ProtocolError("capture_unavailable");
      auto desktop = factory_->GetDesktopDevice();
      auto screens = desktop->GetDesktopMediaList(rtc::kScreen);
      if (screens->UpdateSourceList(false, false) < 1) throw ProtocolError("capture_unavailable");
      const auto selected = screens->GetSource(0);
      if (!selected) throw ProtocolError("capture_unavailable");
      displayCatalog_ = BuildDisplayCatalog(screens);
      capturer_ = desktop->CreateDesktopCapturer(selected, false);
      if (!capturer_) throw ProtocolError("capture_unavailable");
      capturer_->RegisterDesktopCapturerObserver(this);
      source_ = factory_->CreateDesktopSource(capturer_, "desktop", constraints_);
      if (!source_) throw ProtocolError("capture_unavailable");
      track_ = factory_->CreateVideoTrack(source_, "desktop-video");
      if (!track_) throw ProtocolError("capture_unavailable");
      track_->AddRenderer(&captured_);
      auto transceiver = peer_.handle->AddTransceiver(track_);
      auto capabilities = factory_->GetRtpSenderCapabilities(rtc::RTCMediaType::VIDEO)->codecs();
      std::vector<rtc::scoped_refptr<rtc::RTCRtpCodecCapability>> h264;
      for (size_t i = 0; i < capabilities.size(); ++i) if (capabilities[i]->mime_type().std_string() == "video/H264") h264.push_back(capabilities[i]);
      if (!transceiver || h264.empty()) throw ProtocolError("h264_unavailable");
      transceiver->SetCodecPreferences(h264);
      videoSender_ = transceiver->sender();
      rtc::RTCDataChannelInit control; control.id = 0;
      peer_.AddChannel(peer_.handle->CreateDataChannel("control", &control));
      rtc::RTCDataChannelInit motion; motion.id = 1; motion.ordered = false; motion.reliable = false; motion.maxRetransmits = 0;
      peer_.AddChannel(peer_.handle->CreateDataChannel("motion", &motion));
      if (fileRequested_) {
        rtc::RTCDataChannelInit file; file.id = 2; file.ordered = true; file.reliable = true;
        peer_.AddChannel(peer_.handle->CreateDataChannel(nexting::file_channel::kLabel, &file));
      }
      rtc::RTCDataChannelInit wallpaper; wallpaper.id = 4;
      try {
        if (auto channel = peer_.handle->CreateDataChannel(nexting::wallpaper::kLabel, &wallpaper)) peer_.AddChannel(channel);
      } catch (...) { /* Optional channel: keep media usable. */ }
      if (clipboardRequested_) StartClipboard();
      if (!startCaptureAfterOffer_) StartDisplayCapture();
      RECT desktopRect{
        GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
        GetSystemMetrics(SM_XVIRTUALSCREEN) + GetSystemMetrics(SM_CXVIRTUALSCREEN),
        GetSystemMetrics(SM_YVIRTUALSCREEN) + GetSystemMetrics(SM_CYVIRTUALSCREEN)};
      RECT monitor = desktopRect;
      if (captureMonitor_) MonitorRect(captureMonitor_, &monitor);
      if (monitor.right <= monitor.left || monitor.bottom <= monitor.top || desktopRect.right <= desktopRect.left || desktopRect.bottom <= desktopRect.top)
        throw ProtocolError("capture_unavailable");
      captureDisplay_ = {selected->id().std_string(),
        {static_cast<double>(monitor.left), static_cast<double>(monitor.top), static_cast<double>(monitor.right - monitor.left), static_cast<double>(monitor.bottom - monitor.top)},
        static_cast<double>(monitor.right - monitor.left), static_cast<double>(monitor.bottom - monitor.top)};
      const int hostLongestEdge = static_cast<int>((std::max)(captureDisplay_.physical.width, captureDisplay_.physical.height));
      videoAdaptive_ = nexting::video_adaptive::ProgressiveAdaptivePolicy(
          initialQualityPreset_,
          hostLongestEdge > 0 ? std::optional<int>(hostLongestEdge) : std::nullopt,
          initialViewportLongestEdge_);
      ApplyVideoSenderTarget(videoAdaptive_.CurrentTarget());
      captureDesktop_ = {static_cast<double>(desktopRect.left), static_cast<double>(desktopRect.top), static_cast<double>(desktopRect.right - desktopRect.left), static_cast<double>(desktopRect.bottom - desktopRect.top)};
      if (inputRequested_) {
        input_ = std::make_unique<nexting::host_input::HostInputAdapter>(
          nexting::host_input::HostInputConfig{nexting::input::Identity{identity_.account, identity_.session, identity_.generation}, inputEpoch_, captureDisplay_, captureDesktop_, {}},
          inputSink_, [this](std::string status) { peer_.SendChannel("control", status); });
      }
    }
    if (audioRequested_) StartAudio();
    if (micRequested_)
      StartVirtualMic();
    peerInitialized_ = true;
    Json capture = Json::object();
    if (role_ == "host") {
      capture = {{"display", {{"id", captureDisplay_.id}, {"physical", {{"x", captureDisplay_.physical.x}, {"y", captureDisplay_.physical.y}, {"width", captureDisplay_.physical.width}, {"height", captureDisplay_.physical.height}}}, {"encodedWidth", captureDisplay_.encodedWidth}, {"encodedHeight", captureDisplay_.encodedHeight}}},
        {"desktop", {{"x", captureDesktop_.x}, {"y", captureDesktop_.y}, {"width", captureDesktop_.width}, {"height", captureDesktop_.height}}},
        {"displays", displayCatalog_}, {"started", captureStarted_},
        {"inputEpoch", inputRequested_ ? inputEpoch_ : 0}, {"inputSupported", inputRequested_}};
    }
    Emit("peer.created", currentRequest, {{"transportReady", false}, {"capture", capture}});
  }
  void QueueMicFrame(std::string_view data) noexcept {
    if (!micRequested_ || data.empty() ||
        data.size() > nexting::virtual_mic::kMaxControlFrameBytes)
      return;
    try {
      std::lock_guard<std::mutex> lock(micInboxMutex_);
      if (micInbox_.size() >= 128 || micInboxBytes_ + data.size() > 512 * 1024)
        return;
      micInbox_.emplace_back(data);
      micInboxBytes_ += data.size();
    } catch (...) {
    }
  }
  bool ApplyMicHotkeyWin32(const nexting::virtual_mic::HotkeySpec &spec,
                           bool isDown) noexcept {
    if (isDown && !InteractiveDesktop())
      return false;
    const auto mainKey = nexting::input::carbonKey(spec.keyCode);
    if (!mainKey.has_value())
      return false;
    std::vector<INPUT> seq;
    auto pushMod = [&](uint16_t mask, unsigned carbonCode) {
      if ((spec.modifiers & mask) == 0u)
        return;
      if (const auto modKey = nexting::input::carbonKey(carbonCode)) {
        seq.push_back(nexting::input::keyInput(*modKey, isDown));
      }
    };
    if (isDown) {
      pushMod(nexting::virtual_mic::kModControl, 59u);
      pushMod(nexting::virtual_mic::kModOptionAlt, 58u);
      pushMod(nexting::virtual_mic::kModShift, 56u);
      pushMod(nexting::virtual_mic::kModCommandWin, 55u);
      seq.push_back(nexting::input::keyInput(*mainKey, true));
    } else {
      seq.push_back(nexting::input::keyInput(*mainKey, false));
      pushMod(nexting::virtual_mic::kModCommandWin, 55u);
      pushMod(nexting::virtual_mic::kModShift, 56u);
      pushMod(nexting::virtual_mic::kModOptionAlt, 58u);
      pushMod(nexting::virtual_mic::kModControl, 59u);
    }
    if (seq.empty())
      return false;
    const UINT sent =
        SendInput(static_cast<UINT>(seq.size()), seq.data(), sizeof(INPUT));
    if (sent == static_cast<UINT>(seq.size()))
      return true;
    if (isDown && sent > 0u) {
      std::vector<INPUT> rollback;
      rollback.reserve(sent);
      for (UINT i = sent; i > 0u; --i) {
        INPUT up = seq[i - 1u];
        up.ki.dwFlags |= KEYEVENTF_KEYUP;
        rollback.push_back(up);
      }
      (void)SendInput(static_cast<UINT>(rollback.size()), rollback.data(),
                      sizeof(INPUT));
    }
    return false;
  }
  void
  TriggerMicHotkeyPress(const nexting::virtual_mic::HotkeySpec &spec) noexcept {
    if (!ApplyMicHotkeyWin32(spec, true)) {
      const auto fallback = micPolicy_.OnInputUnavailable();
      ExecuteMicActions(fallback, micChannelOpen_.load());
      ApplyPerTakeSwitchAction(micSwitchPolicy_.OnImmediateFailClosed(false),
                               micChannelOpen_.load());
      return;
    }
    if (spec.mode == nexting::virtual_mic::HotkeyMode::Toggle) {
      Sleep(30);
      (void)ApplyMicHotkeyWin32(spec, false);
    } else {
      micHeldHotkey_ = spec;
    }
  }
  void TriggerMicHotkeyRelease(
      const nexting::virtual_mic::HotkeySpec &spec) noexcept {
    if (spec.mode == nexting::virtual_mic::HotkeyMode::Hold) {
      (void)ApplyMicHotkeyWin32(spec, false);
      micHeldHotkey_.reset();
    } else {
      (void)ApplyMicHotkeyWin32(spec, true);
      Sleep(30);
      (void)ApplyMicHotkeyWin32(spec, false);
    }
  }
  void SendMicWireFrame(const std::optional<std::string> &frame) noexcept {
    if (!frame.has_value() || !micChannelOpen_.load())
      return;
    (void)peer_.SendChannel(nexting::virtual_mic::kChannelLabel, *frame, true);
  }
  void EmitMicStateEvent(
      const nexting::virtual_mic::StatusMessage &status) noexcept {
    try {
      Json payload = {
          {"driverState", nexting::virtual_mic::ToString(status.driverState)},
          {"gateState", nexting::virtual_mic::ToString(status.gateState)},
          {"activeTakeId", status.activeTakeId.has_value()
                               ? Json(*status.activeTakeId)
                               : Json(nullptr)},
          {"hotkeyHeld", status.hotkeyHeld},
          {"locked", status.locked},
          {"consumersActive", status.consumersActive},
          {"reason", status.reason.has_value()
                         ? Json(nexting::virtual_mic::ToString(*status.reason))
                         : Json(nullptr)},
          {"defaultInputIsNextingMic",
           status.defaultInput.defaultInputIsNextingMic.value_or(false)},
          {"defaultInputAutoSwitched",
           status.defaultInput.defaultInputAutoSwitched.value_or(false)},
          {"defaultInputBusy",
           status.defaultInput.defaultInputBusy.value_or(false)},
          {"previousDefaultInputName",
           micDefaultInput_ &&
                   !micDefaultInput_->PreviousDefaultInputName().empty()
               ? Json(micDefaultInput_->PreviousDefaultInputName())
               : Json(nullptr)},
      };
      const std::string serialized = payload.dump();
      if (serialized == lastMicStateEmitted_)
        return;
      lastMicStateEmitted_ = serialized;
      Emit("peer.micState", nullptr, std::move(payload));
    } catch (...) {
    }
  }
  void ExecuteMicActions(
      const std::vector<nexting::virtual_mic::GatePolicy::Action> &actions,
      bool allowSend) noexcept {
    using Kind = nexting::virtual_mic::GatePolicy::Action::Kind;
    for (const auto &action : actions) {
      switch (action.kind) {
      case Kind::PressHotkey:
        if (action.hotkey.has_value())
          TriggerMicHotkeyPress(*action.hotkey);
        break;
      case Kind::ReleaseHotkey:
        if (action.hotkey.has_value())
          TriggerMicHotkeyRelease(*action.hotkey);
        break;
      case Kind::OpenAudioGate:
        if (micFeeder_) {
          if (!micFeeder_->IsStarted()) {
            (void)micFeeder_->Start([this] { micDriverIoError_.store(true); });
          }
          if (micFeeder_->IsStarted()) {
            micFeeder_->SetGateOpen(true);
          } else {
            const auto fallback = micPolicy_.OnDriverIOError();
            ExecuteMicActions(fallback, allowSend);
            ApplyPerTakeSwitchAction(
                micSwitchPolicy_.OnImmediateFailClosed(false), allowSend);
            return;
          }
        }
        break;
      case Kind::CloseAudioGate:
        if (micFeeder_)
          micFeeder_->SetGateOpen(false);
        break;
      case Kind::FlushSilence:
        if (micFeeder_)
          micFeeder_->Flush();
        break;
      case Kind::EmitStatus:
        if (action.status.has_value()) {
          EmitMicStateEvent(*action.status);
          if (allowSend)
            SendMicWireFrame(
                nexting::virtual_mic::EncodeStatus(*action.status));
        }
        break;
      }
    }
  }
  void ApplyPerTakeSwitchAction(
      nexting::virtual_mic::PerTakeSwitchPolicy::SwitchAction action,
      bool allowSend) noexcept {
    using Action = nexting::virtual_mic::PerTakeSwitchPolicy::SwitchAction;
    if (action == Action::RestoreOriginal) {
      if (micDefaultInput_)
        (void)micDefaultInput_->RestoreIfOwned();
      RefreshMicEnvironment(allowSend);
    } else if (action == Action::DropOwnershipOnly) {
      if (micDefaultInput_)
        micDefaultInput_->DropOwnershipWithoutRestore();
    }
  }
  void RefreshMicEnvironment(bool allowSend) noexcept {
    const auto telemetry = nexting::virtual_mic::ProbeWindowsDriverTelemetry();
    auto snap = nexting::virtual_mic::QueryWindowsDefaultInputSnapshot();
    const auto effectiveState =
        (telemetry.state == nexting::virtual_mic::DriverState::Ready &&
         snap.publicDevicePresent)
            ? nexting::virtual_mic::DriverState::Ready
        : (telemetry.state == nexting::virtual_mic::DriverState::NotInstalled &&
           !snap.publicDevicePresent)
            ? nexting::virtual_mic::DriverState::NotInstalled
            : nexting::virtual_mic::DriverState::Unavailable;
    const bool lockedNow = !InteractiveDesktop();
    const bool canHotkey = inputRequested_ && inputApproved_ && !lockedNow;

    const auto prevPhase = micPolicy_.CurrentPhase();
    auto actions = micPolicy_.UpdateEnvironment(
        effectiveState, telemetry.consumersActive, canHotkey);
    ExecuteMicActions(actions, allowSend);
    bool restoredInline = false;
    if (effectiveState != nexting::virtual_mic::DriverState::Ready ||
        (prevPhase != nexting::virtual_mic::GatePolicy::Phase::Muted &&
         micPolicy_.CurrentPhase() ==
             nexting::virtual_mic::GatePolicy::Phase::Muted)) {
      if (micSwitchPolicy_.OnImmediateFailClosed(false) ==
          nexting::virtual_mic::PerTakeSwitchPolicy::SwitchAction::
              RestoreOriginal) {
        if (micDefaultInput_)
          (void)micDefaultInput_->RestoreIfOwned();
        restoredInline = true;
      }
    }

    if (lockedNow && !micPolicy_.IsLocked()) {
      ExecuteMicActions(micPolicy_.OnScreenLocked(), allowSend);
      if (micSwitchPolicy_.OnImmediateFailClosed(false) ==
          nexting::virtual_mic::PerTakeSwitchPolicy::SwitchAction::
              RestoreOriginal) {
        if (micDefaultInput_)
          (void)micDefaultInput_->RestoreIfOwned();
        restoredInline = true;
      }
    } else if (!lockedNow && micPolicy_.IsLocked()) {
      ExecuteMicActions(micPolicy_.OnScreenUnlocked(), allowSend);
    }
    if (restoredInline) {
      snap = nexting::virtual_mic::QueryWindowsDefaultInputSnapshot();
    }

    const auto obsAction =
        micSwitchPolicy_.OnObservedSystemDefault(snap.defaultInputIsNextingMic);
    if (obsAction == nexting::virtual_mic::PerTakeSwitchPolicy::SwitchAction::
                         DropOwnershipOnly) {
      if (micDefaultInput_)
        micDefaultInput_->DropOwnershipWithoutRestore();
    } else if (micDefaultInput_) {
      (void)micDefaultInput_->ReconcileOwnership(snap);
    }

    nexting::virtual_mic::DefaultInputHints hints;
    if (effectiveState == nexting::virtual_mic::DriverState::Ready) {
      hints.defaultInputIsNextingMic = snap.defaultInputIsNextingMic;
      hints.defaultInputAutoSwitched =
          micSwitchPolicy_.IsTemporarilyOwned() && micDefaultInput_ &&
          micDefaultInput_->AutoSwitched() && snap.defaultInputIsNextingMic;
      // Unified P1 switches unconditionally on speak start (never skips on
      // busy); keep wire field present as false to avoid stale busy banners.
      hints.defaultInputBusy = false;
    }
    ExecuteMicActions(micPolicy_.UpdateDefaultInputHints(hints), allowSend);
  }
  void StartVirtualMic() noexcept {
    try {
      (void)nexting::virtual_mic::RecoverStaleDefaultInputBackup();
      auto init = rtc::RTCRtpTransceiverInit::Create(
          rtc::RTCRtpTransceiverDirection::kRecvOnly,
          rtc::vector<rtc::string>(std::vector<rtc::string>{"remote-mic"}), {});
      micTransceiver_ =
          peer_.handle->AddTransceiver(rtc::RTCMediaType::AUDIO, init);
      if (micTransceiver_) {
        if (auto rx = micTransceiver_->receiver()) {
          if (auto rxTrack = rx->track()) {
            std::lock_guard<std::mutex> lock(peer_.mutex);
            peer_.micTrackId = rxTrack->id().std_string();
          }
        }
        auto capabilities =
            factory_->GetRtpReceiverCapabilities(rtc::RTCMediaType::AUDIO)
                ->codecs();
        std::vector<rtc::scoped_refptr<rtc::RTCRtpCodecCapability>> opus;
        for (size_t i = 0; i < capabilities.size(); ++i) {
          if (capabilities[i]->mime_type().std_string() == "audio/opus")
            opus.push_back(capabilities[i]);
        }
        if (!opus.empty())
          micTransceiver_->SetCodecPreferences(opus);
      }

      // Dedicated in-band SCTP DataChannel (negotiated = false, matching macOS
      // & Desktop).
      rtc::RTCDataChannelInit micDc;
      micDc.ordered = true;
      micDc.reliable = true;
      micDc.negotiated = false;
      micDc.id = -1;
      if (auto dc = peer_.handle->CreateDataChannel(
              nexting::virtual_mic::kChannelLabel, &micDc)) {
        peer_.AddChannel(dc);
      }

      micFeeder_ = std::make_unique<nexting::virtual_mic::DriverFeeder>();
      peer_.micSink.feeder.store(micFeeder_.get(), std::memory_order_release);
      micDefaultInput_ = std::make_unique<
          nexting::virtual_mic::TemporaryDefaultInputController>(
          identity_.session);
      micDefaultWatcher_ =
          std::make_unique<nexting::virtual_mic::DefaultInputWatcher>();
      micDefaultWatcher_->Start();

      const auto telemetry =
          nexting::virtual_mic::ProbeWindowsDriverTelemetry();
      const auto snap =
          nexting::virtual_mic::QueryWindowsDefaultInputSnapshot();
      const auto initialState =
          (telemetry.state == nexting::virtual_mic::DriverState::Ready &&
           snap.publicDevicePresent)
              ? nexting::virtual_mic::DriverState::Ready
          : (telemetry.state ==
                 nexting::virtual_mic::DriverState::NotInstalled &&
             !snap.publicDevicePresent)
              ? nexting::virtual_mic::DriverState::NotInstalled
              : nexting::virtual_mic::DriverState::Unavailable;
      micPolicy_ = nexting::virtual_mic::GatePolicy(
          initialState, !InteractiveDesktop(), telemetry.consumersActive,
          inputRequested_ && inputApproved_);
      // Unified P1: connected & muted never switches default input on connect;
      // switching happens unconditionally on accepted open gate and restores
      // after postDelay + 180 ms grace (or immediately on fail-closed).
      micSwitchPolicy_ =
          nexting::virtual_mic::PerTakeSwitchPolicy(micAutoSwitch_);
      RefreshMicEnvironment(false);
    } catch (...) {
      // Fail-open relative to screen/input/file transfer.
    }
  }
  void HandleMicControlCommand(const Json &message) {
    if (role_ != "host")
      Invalid();
    Keys(message, {"action", "enabled"});
    const auto action = Text(message, "action", 32);
    if (!micRequested_) {
      Emit("peer.micControlApplied", currentRequest,
           {{"action", action}, {"ok", false}});
      return;
    }
    bool ok = false;
    if (action == "mute") {
      ExecuteMicActions(micPolicy_.OnHostMuted(), micChannelOpen_.load());
      ApplyPerTakeSwitchAction(micSwitchPolicy_.OnImmediateFailClosed(false),
                               micChannelOpen_.load());
      ok = true;
    } else if (action == "restoreDefaultInput") {
      const auto sw = micSwitchPolicy_.OnManualRestoreRequested();
      if (sw == nexting::virtual_mic::PerTakeSwitchPolicy::SwitchAction::
                    RestoreOriginal) {
        ok = micDefaultInput_ && micDefaultInput_->RestoreIfOwned();
      }
      RefreshMicEnvironment(micChannelOpen_.load());
    } else if (action == "switchDefaultInput") {
      RefreshMicEnvironment(false);
      const auto snap =
          nexting::virtual_mic::QueryWindowsDefaultInputSnapshot();
      const bool driverReady = micPolicy_.CurrentDriverState() ==
                                   nexting::virtual_mic::DriverState::Ready &&
                               snap.publicDevicePresent;
      if (driverReady) {
        const auto sw = micSwitchPolicy_.OnManualSwitchRequested(
            snap.defaultInputIsNextingMic);
        if (sw == nexting::virtual_mic::PerTakeSwitchPolicy::SwitchAction::
                      SwitchToNexting) {
          const bool switched =
              micDefaultInput_ && micDefaultInput_->TrySwitchTemporary(true);
          micSwitchPolicy_.ConfirmManualSwitchResult(
              switched && micDefaultInput_ && micDefaultInput_->AutoSwitched());
          ok = switched;
        } else {
          ok = snap.defaultInputIsNextingMic;
        }
      }
      RefreshMicEnvironment(micChannelOpen_.load());
    } else if (action == "setAutoSwitch") {
      if (!message.contains("enabled") || !message["enabled"].is_boolean())
        Invalid();
      micAutoSwitch_ = message["enabled"].get<bool>();
      micSwitchPolicy_.SetAutoSwitchEnabled(micAutoSwitch_);
      ok = nexting::virtual_mic::WriteAutoSwitchConfig(micAutoSwitch_);
    } else {
      Invalid();
    }
    Emit("peer.micControlApplied", currentRequest,
         {{"action", action}, {"ok", ok}});
  }
  void TickVirtualMic() noexcept {
    if (!micRequested_ || role_ != "host")
      return;
    const double nowSec = static_cast<double>(NowMs()) / 1000.0;
    const bool isOpen = micChannelOpen_.load();

    if (isOpen && !micChannelWasOpen_) {
      micChannelWasOpen_ = true;
      RefreshMicEnvironment(false);
      if (micPolicy_.CurrentDriverState() ==
              nexting::virtual_mic::DriverState::Ready &&
          micFeeder_ && !micFeeder_->IsStarted()) {
        if (!micFeeder_->Start([this] { micDriverIoError_.store(true); })) {
          ExecuteMicActions(micPolicy_.OnDriverIOError(), false);
          ApplyPerTakeSwitchAction(
              micSwitchPolicy_.OnImmediateFailClosed(false), false);
        }
      }
      SendMicWireFrame(
          nexting::virtual_mic::EncodeHello(micPolicy_.MakeHello()));
      EmitMicStateEvent(micPolicy_.MakeStatus());
    } else if (!isOpen && micChannelWasOpen_) {
      micChannelWasOpen_ = false;
      ExecuteMicActions(micPolicy_.OnTransportLost(), false);
      ApplyPerTakeSwitchAction(micSwitchPolicy_.OnImmediateFailClosed(false),
                               false);
    }

    if (micTransportLost_.exchange(false)) {
      ExecuteMicActions(micPolicy_.OnTransportLost(), isOpen);
      ApplyPerTakeSwitchAction(micSwitchPolicy_.OnImmediateFailClosed(false),
                               isOpen);
    }
    if (micDriverIoError_.exchange(false)) {
      ExecuteMicActions(micPolicy_.OnDriverIOError(), isOpen);
      ApplyPerTakeSwitchAction(micSwitchPolicy_.OnImmediateFailClosed(false),
                               isOpen);
    }

    // Immediate lock-screen / UAC secure desktop fail-closed check every tick
    // (~10 ms).
    const bool lockedNow = !InteractiveDesktop();
    if (lockedNow && !micPolicy_.IsLocked()) {
      ExecuteMicActions(micPolicy_.OnScreenLocked(), isOpen);
      ApplyPerTakeSwitchAction(micSwitchPolicy_.OnImmediateFailClosed(false),
                               isOpen);
    } else if (!lockedNow && micPolicy_.IsLocked()) {
      ExecuteMicActions(micPolicy_.OnScreenUnlocked(), isOpen);
    }

    // Drain incoming remote-mic control frames.
    std::deque<std::string> inbox;
    {
      std::lock_guard<std::mutex> lock(micInboxMutex_);
      inbox.swap(micInbox_);
      micInboxBytes_ = 0;
    }
    for (const auto &raw : inbox) {
      const auto decoded = nexting::virtual_mic::DecodeFrame(raw);
      if (!decoded.has_value())
        continue;
      using Kind = nexting::virtual_mic::DecodedMessage::Kind;
      if (decoded->kind == Kind::Gate) {
        RefreshMicEnvironment(isOpen);
        const std::optional<uint64_t> epoch =
            inputRequested_ && inputEpoch_ > 0
                ? std::optional<uint64_t>(inputEpoch_)
                : std::nullopt;
        // Unified P1: on every accepted open gate, cancel any pending 180 ms
        // grace and unconditionally switch default input (ignoring busy state,
        // never permanently latching on transient failure).
        if (decoded->gate.open &&
            micPolicy_.CanAcceptOpenGate(decoded->gate, epoch)) {
          const auto snap =
              nexting::virtual_mic::QueryWindowsDefaultInputSnapshot();
          const bool driverReady = micPolicy_.CurrentDriverState() ==
                                   nexting::virtual_mic::DriverState::Ready;
          const auto sw = micSwitchPolicy_.OnTakeAccepted(
              driverReady, snap.defaultInputIsNextingMic);
          if (sw == nexting::virtual_mic::PerTakeSwitchPolicy::SwitchAction::
                        SwitchToNexting &&
              micDefaultInput_) {
            const bool switched =
                micDefaultInput_->TrySwitchTemporary(/*ignoreBusyCheck=*/true);
            micSwitchPolicy_.ConfirmAutoSwitchResult(
                switched && micDefaultInput_->AutoSwitched());
            RefreshMicEnvironment(false);
          }
        }
        const auto prevPhase = micPolicy_.CurrentPhase();
        const auto gateActions =
            micPolicy_.HandleGate(decoded->gate, epoch, nowSec);
        ExecuteMicActions(gateActions, isOpen);
        bool gateFailedClosed = false;
        for (const auto &act : gateActions) {
          if (act.kind ==
                  nexting::virtual_mic::GatePolicy::Action::Kind::EmitStatus &&
              act.status.has_value() && act.status->reason.has_value()) {
            gateFailedClosed = true;
            break;
          }
        }
        if (gateFailedClosed) {
          ApplyPerTakeSwitchAction(
              micSwitchPolicy_.OnImmediateFailClosed(false), isOpen);
        } else if (!decoded->gate.open &&
                   prevPhase !=
                       nexting::virtual_mic::GatePolicy::Phase::Muted &&
                   micPolicy_.CurrentPhase() ==
                       nexting::virtual_mic::GatePolicy::Phase::Muted) {
          micSwitchPolicy_.OnNormalSpeakEnded(nowSec);
        }
      } else if (decoded->kind == Kind::Keepalive) {
        ExecuteMicActions(
            micPolicy_.HandleKeepalive(decoded->keepalive, nowSec), isOpen);
      } else if (decoded->kind == Kind::Probe) {
        RefreshMicEnvironment(false);
        if (isOpen)
          SendMicWireFrame(
              nexting::virtual_mic::EncodeStatus(micPolicy_.MakeStatus()));
      }
    }

    // Enforce 3 s keepalive timeout + preDelayMs / postDelayMs timers.
    const auto phaseBeforeTick = micPolicy_.CurrentPhase();
    const auto tickActions = micPolicy_.Tick(nowSec);
    ExecuteMicActions(tickActions, isOpen);
    if (phaseBeforeTick != nexting::virtual_mic::GatePolicy::Phase::Muted &&
        micPolicy_.CurrentPhase() ==
            nexting::virtual_mic::GatePolicy::Phase::Muted) {
      bool failClosed = false;
      for (const auto &act : tickActions) {
        if (act.kind ==
                nexting::virtual_mic::GatePolicy::Action::Kind::EmitStatus &&
            act.status.has_value() && act.status->reason.has_value()) {
          failClosed = true;
          break;
        }
      }
      if (failClosed) {
        ApplyPerTakeSwitchAction(micSwitchPolicy_.OnImmediateFailClosed(false),
                                 isOpen);
      } else {
        // postDelayMs + hotkey release just completed: arm 180 ms grace timer.
        micSwitchPolicy_.OnNormalSpeakEnded(nowSec);
      }
    }

    // Enforce 180 ms tail-restore grace timer expiry.
    ApplyPerTakeSwitchAction(micSwitchPolicy_.Tick(nowSec), isOpen);

    // Periodic driver & default-input telemetry refresh (or immediate on WASAPI
    // change).
    const int64_t nowMs = NowMs();
    const bool watcherChanged =
        micDefaultWatcher_ && micDefaultWatcher_->ConsumeChanged();
    if (watcherChanged || nowMs >= nextMicPollMs_) {
      nextMicPollMs_ = nowMs + 500;
      RefreshMicEnvironment(isOpen);
    }
  }
  void StartAudio() noexcept {
    try {
      rtc::RTCAudioOptions options;
      options.echo_cancellation = false;
      options.auto_gain_control = false;
      options.noise_suppression = false;
      audioSource_ = factory_->CreateAudioSource(
          "windows-system-output", rtc::RTCAudioSource::kCustom, options);
      if (!audioSource_ || audioSource_->GetSourceType() != rtc::RTCAudioSource::kCustom) throw std::runtime_error("audio_setup_failed");
      audioTrack_ = factory_->CreateAudioTrack(audioSource_, "windows-system-audio");
      if (!audioTrack_) throw std::runtime_error("audio_setup_failed");
      auto init = rtc::RTCRtpTransceiverInit::Create(rtc::RTCRtpTransceiverDirection::kSendOnly,
          rtc::vector<rtc::string>(std::vector<rtc::string>{"screen"}), {});
      audioTransceiver_ = peer_.handle->AddTransceiver(audioTrack_, init);
      if (!audioTransceiver_) throw std::runtime_error("audio_setup_failed");
      auto capabilities = factory_->GetRtpSenderCapabilities(rtc::RTCMediaType::AUDIO)->codecs();
      std::vector<rtc::scoped_refptr<rtc::RTCRtpCodecCapability>> opus;
      for (size_t i = 0; i < capabilities.size(); ++i) if (capabilities[i]->mime_type().std_string() == "audio/opus") opus.push_back(capabilities[i]);
      if (opus.empty()) throw std::runtime_error("audio_setup_failed");
      audioTransceiver_->SetCodecPreferences(opus);
      audioSender_ = std::make_unique<nexting::audio::Sender>(audioSource_);
      if (!audioSender_->Start()) throw std::runtime_error("audio_setup_failed");
    } catch (...) {
      audioFailure_ = "audio_setup_failed";
      if (audioSender_) audioSender_->Stop();
      if (audioTrack_) audioTrack_->set_enabled(false);
    }
  }
  void EmitAudio(const Stats& stats) {
    nexting::audio::CaptureStats capture;
    const auto decoded = nexting::audio::ReadFrameCounts(peer_.audio.frames, peer_.audio.audibleFrames);
    if (audioSender_) capture = audioSender_->Stats();
    if (audioFailure_ != "none") { capture.state = "failed"; capture.error = audioFailure_; }
    if (role_ == "controller" && peer_.audio.present.load()) capture.state = decoded.total > 0 ? "running" : "starting";
    Emit("peer.audio", nullptr, {{"state", capture.state}, {"captureMode", capture.mode}, {"error", capture.error},
      {"capturedFrames", capture.capturedFrames}, {"audibleFrames", capture.audibleFrames},
      {"packetsSent", stats.audioPackets}, {"bytesSent", stats.audioBytes},
      {"decodedFrames", decoded.total}, {"decodedAudibleFrames", decoded.audible}});
  }
  void BeginDescription(bool offer) {
    if (operation_) throw ProtocolError("operation_in_progress");
    if ((offer && role_ != "host") || (!offer && (role_ != "controller" || !remoteDescription_))) throw ProtocolError("invalid_state");
    auto promise = std::make_shared<std::promise<Completion>>();
    operation_ = std::make_unique<Operation>();
    operation_->request = currentRequest; operation_->type = offer ? "offer" : "answer"; operation_->stage = "create";
    operation_->deadline = Clock::now() + kOperationTimeout; operation_->future = promise->get_future();
    const auto ok = [promise](rtc::string sdp, rtc::string) { promise->set_value({true, sdp.std_string()}); };
    const auto fail = [promise](const char*) { promise->set_value({false, {}}); };
    if (offer) peer_.handle->CreateOffer(ok, fail, constraints_); else peer_.handle->CreateAnswer(ok, fail, constraints_);
  }
  void SetDescription(const std::string& sdp, const std::string& type, bool local) {
    auto promise = std::make_shared<std::promise<Completion>>();
    operation_->future = promise->get_future(); operation_->stage = local ? "setLocal" : "setRemote";
    operation_->sdp = sdp;
    const auto ok = [promise]() { promise->set_value({true, {}}); };
    const auto fail = [promise](const char*) { promise->set_value({false, {}}); };
    if (local) peer_.handle->SetLocalDescription(sdp, type, ok, fail); else peer_.handle->SetRemoteDescription(sdp, type, ok, fail);
  }
  void AddCandidate(const Json& message) {
    Keys(message, {"candidate", "sdpMid", "sdpMLineIndex"});
    Candidate candidate{Text(message, "sdpMid", 256, true), Integer(message, "sdpMLineIndex", 0, 65535), Text(message, "candidate", 16384)};
    rtc::SdpParseError error;
    if (!rtc::RTCIceCandidate::Create(candidate.sdp, candidate.mid, candidate.index, &error)) throw ProtocolError("invalid_candidate");
    if (!remoteDescription_) {
      if (queuedCandidates_.size() >= 128) throw ProtocolError("candidate_queue_full");
      queuedCandidates_.push_back({currentRequest, candidate}); Emit("peer.candidateQueued", currentRequest);
    } else {
      peer_.handle->AddCandidate(candidate.mid, candidate.index, candidate.sdp);
      Emit("peer.candidateSubmitted", currentRequest);
    }
  }
  // Return true only for an authorized local close. Every other failure is
  // fail-closed and uses the existing bound tuple in its error receipt.
  bool Command(const Json& message) {
    currentRequest.clear();
    if (!message.contains("version") || !message["version"].is_number_integer()) Invalid();
    if (message["version"] != 1) throw ProtocolError("unsupported_version");
    const auto identity = Identity::Read(message);
    if (bound_ && !identity_.Same(identity)) throw ProtocolError("identity_mismatch");
    const auto type = Text(message, "type", 64);
    if (type == "peer.fileSend") {
      if (!bound_ || !peerInitialized_ || !message.contains("requestId") || !message["requestId"].is_null()) Invalid();
      SendFileFrame(message);
      return false;
    }
    const auto request = Text(message, "requestId", 64);
    if (!SafeId(request)) Invalid();
    currentRequest = request;
    if (requests_.size() >= 4096 || !requests_.insert(request).second) throw ProtocolError("invalid_message");
    if (!bound_) {
      if (type != "peer.create") Invalid();
      Create(message, identity); return false;
    }
    if (type == "peer.close") { Keys(message, {}); return true; }
    if (!peerInitialized_) throw ProtocolError("operation_in_progress");
    if (type == "peer.offer") {
      Keys(message, {"iceRestart"});
      const bool restart = message.contains("iceRestart") && message["iceRestart"].is_boolean() && message["iceRestart"].get<bool>();
      if (message.contains("iceRestart") && !message["iceRestart"].is_boolean()) Invalid();
      // A controller whose network changed needs new ICE credentials; the next offer carries them.
      if (restart) { if (role_ != "host" || !remoteDescription_) throw ProtocolError("invalid_state"); peer_.handle->RestartIce(); }
      BeginDescription(true);
    } else if (type == "peer.answer") { Keys(message, {}); BeginDescription(false); }
    else if (type == "peer.setDescription") {
      Keys(message, {"descriptionType", "sdp"});
      const auto descriptionType = Text(message, "descriptionType", 6);
      if ((role_ == "host" && descriptionType != "answer") || (role_ == "controller" && descriptionType != "offer")) throw ProtocolError("invalid_state");
      const auto sdp = Text(message, "sdp", kSdpLimit);
      if ((terminalOnly_ || fileOnly_) && (sdp.find("m=audio ") != std::string::npos || sdp.find("m=video ") != std::string::npos))
        throw ProtocolError(fileOnly_ ? "file_media_forbidden" : "terminal_media_forbidden");
      if (micOnly_ && sdp.find("m=video ") != std::string::npos)
        throw ProtocolError("mic_only_video_forbidden");
      if (operation_) throw ProtocolError("operation_in_progress");
      operation_ = std::make_unique<Operation>(); operation_->request = request; operation_->type = descriptionType;
      operation_->deadline = Clock::now() + kOperationTimeout;
      SetDescription(sdp, descriptionType, false);
    } else if (type == "peer.addCandidate") AddCandidate(message);
    else if (type.rfind("peer.terminal",0)==0) TerminalCommand(type,message);
    else if (type == "peer.micControl")
      HandleMicControlCommand(message);
    else if (type == "peer.inputGate" && !terminalOnly_ && !fileOnly_ &&
             !micOnly_)
      ConfigureInputGate(message);
    else Invalid();
    return false;
  }
  void TickOperation() {
    if (!operation_) return;
    if (Clock::now() >= operation_->deadline) { currentRequest = operation_->request; throw ProtocolError("operation_timeout"); }
    if (operation_->future.wait_for(std::chrono::milliseconds(0)) != std::future_status::ready) return;
    const auto completion = operation_->future.get();
    currentRequest = operation_->request;
    if (operation_->stage == "initialize") {
      if (!completion.ok) throw ProtocolError("native_initialize_failed");
      operation_.reset();
      FinishCreate();
      return;
    }
    if (!completion.ok) throw ProtocolError("description_failed");
    if (operation_->stage == "create") {
      if (completion.sdp.empty() || completion.sdp.size() > kSdpLimit) throw ProtocolError("description_failed");
      SetDescription(completion.sdp, operation_->type, true);
    } else {
      const auto request = operation_->request;
      const auto type = operation_->type;
      const bool startCapture = operation_->stage == "setLocal" && type == "offer" &&
        startCaptureAfterOffer_ && !captureStarted_;
      if (operation_->stage == "setLocal") {
        if (micTransceiver_) {
          std::lock_guard<std::mutex> lock(peer_.mutex);
          peer_.micMid = micTransceiver_->mid().std_string();
        }
        Emit("peer.description", request,
             {{"descriptionType", type}, {"sdp", operation_->sdp}});
      } else {
        remoteDescription_ = true;
        Emit("peer.descriptionApplied", request, {{"descriptionType", type}});
        for (const auto& item : queuedCandidates_) {
          peer_.handle->AddCandidate(item.candidate.mid, item.candidate.index, item.candidate.sdp);
        }
        queuedCandidates_.clear();
      }
      operation_.reset();
      if (startCapture) {
        // The offer is already queued to the independent pipe writer. The host
        // can signal it to the controller while desktop capture starts here.
        currentRequest.clear();
        if (inputPipe_) {
          inputPipe_->Poll();
          if (inputPipe_->eof) return;
        }
        StartDisplayCapture();
      }
    }
  }
  void BeginStats() {
    auto promise = std::make_shared<std::promise<Stats>>();
    statsFuture_ = promise->get_future(); statsDeadline_ = Clock::now() + kOperationTimeout;
    const bool host = role_ == "host";
    peer_.handle->GetStats([promise, host](rtc::vector<rtc::scoped_refptr<rtc::MediaRTCStats>> reports) {
      Stats stats; std::map<std::string, std::string> codecs; std::string codecId;
      std::string videoTransportId;
      std::map<std::string, std::string> transportSelectedPair;
      std::map<std::string, std::string> candidateTypes;
      struct PairInfo {
        std::string state, localId, remoteId;
        bool selected = false, nominated = false;
        std::optional<int> availableOutgoingBitrateBps;
      };
      std::map<std::string, PairInfo> pairs;
      for (size_t i = 0; i < reports.size(); ++i) {
        const auto report = reports[i]; const auto type = report->type().std_string();
        const auto id = report->id().std_string();
        const auto members = report->Members();
        std::string kind;
        for (size_t j = 0; j < members.size(); ++j) {
          if (members[j]->IsDefined() && members[j]->GetName().std_string() == "kind") kind = members[j]->ValueString().std_string();
        }
        PairInfo pair;
        for (size_t j = 0; j < members.size(); ++j) {
          const auto member = members[j]; if (!member->IsDefined()) continue;
          const auto name = member->GetName().std_string();
          if (type == "codec" && name == "mimeType") codecs[id] = member->ValueString().std_string();
          if ((type == "local-candidate" || type == "remote-candidate") && name == "candidateType") candidateTypes[id] = member->ValueString().std_string();
          if (type == "transport" && name == "selectedCandidatePairId") transportSelectedPair[id] = member->ValueString().std_string();
          if (type == "candidate-pair") {
            if (name == "state") pair.state = member->ValueString().std_string();
            else if (name == "localCandidateId") pair.localId = member->ValueString().std_string();
            else if (name == "remoteCandidateId") pair.remoteId = member->ValueString().std_string();
            else if (name == "selected") pair.selected = member->ValueBool();
            else if (name == "nominated") pair.nominated = member->ValueBool();
            else if (name == "availableOutgoingBitrate") {
              const double bps = member->ValueDouble();
              if (std::isfinite(bps) && bps > 0 && bps < 1e9) pair.availableOutgoingBitrateBps = static_cast<int>(bps);
            }
          }
          if (kind == "video" && type == (host ? "outbound-rtp" : "inbound-rtp") && name == "codecId") codecId = member->ValueString().std_string();
          if (kind == "video" && type == "outbound-rtp") {
            if (name == "framesEncoded") stats.encoded = member->ValueUint32();
            else if (name == "transportId") videoTransportId = member->ValueString().std_string();
            else if (name == "qualityLimitationReason") stats.qualityLimitationReason = member->ValueString().std_string();
          }
          if (kind == "video" && type == "remote-inbound-rtp" && name == "fractionLost") {
            const double loss = member->ValueDouble();
            if (std::isfinite(loss) && loss >= 0.0 && loss <= 1.0) stats.lossFraction = loss;
          }
          if (kind == "audio" && type == "outbound-rtp" && name == "packetsSent") stats.audioPackets += member->ValueUint64();
          if (kind == "audio" && type == "outbound-rtp" && name == "bytesSent") stats.audioBytes += member->ValueUint64();
        }
        if (type == "candidate-pair") pairs[id] = std::move(pair);
      }
      const PairInfo* activePair = nullptr;
      if (!videoTransportId.empty()) {
        const auto tit = transportSelectedPair.find(videoTransportId);
        if (tit != transportSelectedPair.end()) {
          const auto pit = pairs.find(tit->second);
          if (pit != pairs.end() && pit->second.state == "succeeded") activePair = &pit->second;
        }
      }
      if (!activePair) {
        for (const auto& kv : transportSelectedPair) {
          const auto pit = pairs.find(kv.second);
          if (pit != pairs.end() && pit->second.state == "succeeded") { activePair = &pit->second; break; }
        }
      }
      if (!activePair) {
        for (const auto& kv : pairs) {
          if (kv.second.state == "succeeded" && kv.second.selected) { activePair = &kv.second; break; }
        }
      }
      if (!activePair) {
        for (const auto& kv : pairs) {
          if (kv.second.state == "succeeded" && kv.second.nominated) { activePair = &kv.second; break; }
        }
      }
      if (activePair) {
        stats.availableOutgoingBitrateBps = activePair->availableOutgoingBitrateBps;
        const auto lit = candidateTypes.find(activePair->localId);
        const auto rit = candidateTypes.find(activePair->remoteId);
        if (lit != candidateTypes.end() && rit != candidateTypes.end()) {
          const bool isRelay = (lit->second == "relay" || rit->second == "relay");
          stats.directPath = !isRelay;
          stats.relayPath = isRelay;
        }
      }
      stats.codec = codecs[codecId]; promise->set_value(stats);
    }, [promise](const char*) { promise->set_exception(std::make_exception_ptr(ProtocolError("stats_failed"))); });
  }
  void Tick() {
    if (!peer_.handle || closing_) return;
    TickOperation();
    if (!peerInitialized_) return;
    if (terminalOnly_) TickTerminal();
    else if (fileOnly_) TickFile();
    else if (micOnly_)
      TickVirtualMic();
    else {
      TickDisplaySwitch();
      TickCaptureHealth();
      RefreshCaptureGate();
      TickClipboard();
      TickWallpaper();
      TickFile();
      TickVirtualMic();
      DrainReceiverFeedback();
    }
    std::vector<Candidate> candidates;
    { std::lock_guard<std::mutex> lock(peer_.mutex); candidates.swap(peer_.candidates); }
    for (const auto& candidate : candidates) Emit("peer.candidate", nullptr, {{"candidate", candidate.sdp}, {"sdpMid", candidate.mid}, {"sdpMLineIndex", candidate.index}});
    const auto state = peer_.handle->peer_connection_state();
    if (state != lastState_) {
      static const char* names[] = {"new", "connecting", "connected", "disconnected", "failed", "closed"};
      if (state < 0 || state > rtc::RTCPeerConnectionStateClosed) throw ProtocolError("native_state_failed");
      Emit("peer.state", nullptr, {{"state", names[state]}}); lastState_ = state;
    }
    if (terminalOnly_ || fileOnly_ || micOnly_)
      return;
    if (statsFuture_.valid()) {
      if (Clock::now() >= statsDeadline_) throw ProtocolError("operation_timeout");
      if (statsFuture_.wait_for(std::chrono::milliseconds(0)) == std::future_status::ready) {
        const auto stats = statsFuture_.get();
        if (role_ == "host" && videoSender_) {
          const int64_t nowMs = NowMs();
          if (nowMs - lastAdaptiveTickMs_ >= 950) {
            const int encodedDelta = stats.encoded >= lastEncodedFrames_
                ? static_cast<int>((std::min)(uint64_t(1000), stats.encoded - lastEncodedFrames_))
                : 0;
            lastEncodedFrames_ = stats.encoded;
            lastAdaptiveTickMs_ = nowMs;
            const bool freshFeedback = lastFeedbackMs_ > 0 && (nowMs - lastFeedbackMs_) <= 15000;
            const bool bwLimited = stats.qualityLimitationReason == "bandwidth"
                || (stats.availableOutgoingBitrateBps && *stats.availableOutgoingBitrateBps < 500'000);
            nexting::video_adaptive::Sample sample;
            sample.availableBitrateBps = stats.availableOutgoingBitrateBps;
            sample.lossFraction = stats.lossFraction;
            sample.activeFrames = encodedDelta;
            sample.playoutLimited = freshFeedback && playoutLimited_;
            sample.decodeLimited = freshFeedback && decodeLimited_;
            sample.cpuLimited = stats.qualityLimitationReason == "cpu";
            sample.thermalLimited = freshFeedback && remoteThermalLimited_;
            sample.bandwidthStarved = bwLimited && encodedDelta == 0 && captured_.frames.load() > 0;
            sample.directPath = stats.directPath;
            sample.relayPath = stats.relayPath;
            sample.nowMs = nowMs;
            const auto target = videoAdaptive_.Consume(sample);
            if (target.changed) ApplyVideoSenderTarget(target);
          }
        }
        Emit("peer.media", nullptr, {{"capturedFrames", captured_.frames.load()}, {"encodedFrames", stats.encoded}, {"decodedFrames", decoded_.frames.load()}, {"codec", stats.codec}, {"transportReady", false}});
        EmitAudio(stats);
        EmitClipboard();
        nextStats_ = Clock::now() + std::chrono::milliseconds(500);
      }
    } else if (Clock::now() >= nextStats_) BeginStats();
  }
  void Close(const Json& request) {
    closing_ = true; passwordCancelled_ = true; terminalAdmitted_ = false;
    for(auto& queued:terminalControlQueue_)nexting::terminal::Wipe(queued);
    for(auto& queued:terminalOutputQueue_)nexting::terminal::Wipe(queued);
    terminalControlQueue_.clear();terminalOutputQueue_.clear();
    {std::lock_guard<std::mutex> lock(terminalInboxMutex_);for(auto& item:terminalInbox_)nexting::terminal::Wipe(item.second);terminalInbox_.clear();}
    fileOutQueue_.clear(); fileOutBytes_ = 0; fileFlowPaused_ = false;
    {std::lock_guard<std::mutex> lock(fileInboxMutex_); fileInbox_.clear(); fileInboxBytes_ = 0;}
    terminalOs_.reset();
    operation_.reset(); queuedCandidates_.clear();
    if (micHeldHotkey_.has_value()) {
      (void)ApplyMicHotkeyWin32(*micHeldHotkey_, false);
      micHeldHotkey_.reset();
    }
    if (micFeeder_)
      micFeeder_->SetGateOpen(false);
    if (micDefaultWatcher_)
      micDefaultWatcher_->Stop();
    if (audioSender_)
      audioSender_->RequestStop();
    if (clipboard_)
      clipboard_->Close();
    if (clipboardWatcher_)
      clipboardWatcher_->Stop();
    if (input_)
      input_->stop();
    if (audioSender_)
      audioSender_->Stop();
    switchingDisplayCapture_.store(false, std::memory_order_release);
    displaySwitch_.Reset();
    pendingDisplayTarget_.reset();
    DetachDisplayMarkerRelay(false);
    if (capturer_) {
      capturer_->DeRegisterDesktopCapturerObserver();
      capturer_->Stop();
    }
    if (track_)
      track_->RemoveRenderer(&captured_);
    peer_.micSink.feeder.store(nullptr, std::memory_order_release);
    peer_.Close(factory_);
    if (micFeeder_)
      micFeeder_->Stop();
    micFeeder_.reset();
    micTransceiver_ = nullptr;
    micDefaultWatcher_.reset();
    (void)micSwitchPolicy_.OnImmediateFailClosed(true);
    if (micDefaultInput_)
      micDefaultInput_->RestoreIfOwned();
    micDefaultInput_.reset();
    {
      std::lock_guard<std::mutex> lock(micInboxMutex_);
      micInbox_.clear();
      micInboxBytes_ = 0;
    }
    audioSender_.reset(); audioTransceiver_ = nullptr; audioTrack_ = nullptr; audioSource_ = nullptr;
    clipboard_.reset(); clipboardWatcher_.reset();
    input_.reset();
    track_ = nullptr; source_ = nullptr; capturer_ = nullptr; videoSender_ = nullptr; constraints_ = nullptr;
    if (factoryInitialized_) factory_->Terminate(); factoryInitialized_ = false;
    factory_ = nullptr;
    if (initialized_) rtc::LibWebRTC::Terminate(); initialized_ = false;
    if (sockets_) WSACleanup(); sockets_ = false;
    Emit("peer.closed", request);
  }
};

int Serve(bool warm = false) {
  // A stalled SDK call or blocked final pipe drain cannot leave capture alive.
  std::atomic<int64_t> watchdogDeadline{NowMs() + 15000};
  std::atomic<bool> finished{false};
  std::thread watchdog([&] {
    while (!finished.load()) {
      if (NowMs() >= watchdogDeadline.load()) std::_Exit(3);
      std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }
  });
  Output output;
  Input input;
  Session session(output, &input);
  int status = 0;
  Json closeRequest = nullptr;
  try {
    if (GetFileType(GetStdHandle(STD_INPUT_HANDLE)) != FILE_TYPE_PIPE || GetFileType(GetStdHandle(STD_OUTPUT_HANDLE)) != FILE_TYPE_PIPE) Invalid();
    if (warm) session.PrepareRuntime();
    bool stop = false;
    while (!stop) {
      watchdogDeadline = NowMs() + 15000;
      input.Poll();
      if (input.eof) break;
      if (output.failed || output.WriteStalled(5000)) throw ProtocolError("output_unavailable");
      while (!input.lines.empty()) {
        auto line = std::move(input.lines.front()); input.lines.pop_front();
        session.currentRequest.clear();
        auto message = Parse(line);
        if (session.Command(message)) { closeRequest = session.currentRequest; stop = true; break; }
      }
      if (!stop) session.Tick();
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
  } catch (const ProtocolError& error) { status = 2; session.Error(error.code); }
  catch (const std::exception&) { status = 2; session.Error("native_operation_failed"); }
  watchdogDeadline = NowMs() + 5000;
  session.Close(closeRequest);
  output.Stop();
  finished = true; watchdog.join();
  return status;
}
}  // namespace native_worker
