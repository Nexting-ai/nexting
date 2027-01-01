#include "peer.hpp"
#include "clipboard.hpp"
#include "input.hpp"
#include "pipewire_control.hpp"
#include "portal.hpp"
#include "remote_mic_gate_policy.hpp"
#include "remote_mic_wire.hpp"
#include "screen_lock.hpp"
#include "terminal.hpp"
#include "virtual_mic.hpp"

#include "../../windows-remote-native/src/audio_buffer.hpp"
#include "../../windows-remote-native/src/terminal_buffer.hpp"
#include "../../windows-remote-native/src/video_adaptive_policy.hpp"

#include <glib-unix.h>
#include <gst/app/gstappsink.h>
#include <gst/sdp/sdp.h>
#include <gst/video/video-event.h>
#include <gst/webrtc/webrtc.h>
#include <nlohmann/json.hpp>

#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <csignal>
#include <cstring>
#include <cstdint>
#include <initializer_list>
#include <deque>
#include <fcntl.h>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <stdexcept>
#include <sys/prctl.h>
#include <string>
#include <string_view>
#include <utility>
#include <vector>
#include <unistd.h>

namespace nexting::linux_remote {
namespace {

using Json = nlohmann::json;
using Bytes = std::shared_ptr<GBytes>;
using Description = std::unique_ptr<GstWebRTCSessionDescription, decltype(&gst_webrtc_session_description_free)>;
constexpr size_t kInputLimit = 65536;
constexpr size_t kSdpLimit = 1024 * 1024;
constexpr size_t kLineLimit = 6'400'000;
// The default SCTP message limit is 64 KiB. GStreamer 1.28 can also
// deliver larger SCTP messages as partial buffers, losing wire framing.
constexpr size_t kMaxFrame = 64 * 1024;
constexpr size_t kMaxBase64 = (192 * 1024 + 2) / 3 * 4;
constexpr size_t kBufferLimit = 8 * 1024 * 1024;
constexpr size_t kQueueLimit = 512;
// Callback inbox headroom: optional clipboard bursts (up to 4 MiB PNG = 257 base64 frames / ~5.7 MiB)
// stay below 50% so 8 MiB / 512 frames remain reserved for session control, input, and files.
constexpr size_t kCallbackBufferLimit = 16 * 1024 * 1024;
constexpr size_t kCallbackQueueLimit = 1024;
constexpr guint64 kFileHigh = 256 * 1024;
constexpr guint64 kFileLow = 128 * 1024;
constexpr char kTerminalControl[] = "terminal-control-v1";
constexpr char kTerminalOutput[] = "terminal-output-v1";
constexpr size_t kTerminalFrame = 16 * 1024;
constexpr size_t kTerminalHigh = 256 * 1024;
constexpr auto kSafeInteger = 9007199254740991ULL;
constexpr char kDisplayId[] = "portal-monitor";

class ProtocolError : public std::runtime_error {
 public:
  using std::runtime_error::runtime_error;
};

void require(bool condition, const char* code = "invalid_message") {
  if (!condition) throw ProtocolError(code);
}

std::string readText(const Json& row, const char* field, size_t limit, bool empty = false) {
  const auto& value = row.at(field);
  require(value.is_string());
  auto result = value.get<std::string>();
  require((empty || !result.empty()) && result.size() <= limit && result.find('\0') == std::string::npos);
  return result;
}

uint64_t readInteger(const Json& row, const char* field, uint64_t low, uint64_t high) {
  const auto& value = row.at(field);
  require(value.is_number_unsigned() || (value.is_number_integer() && value.get<int64_t>() >= 0));
  const auto result = value.get<uint64_t>();
  require(result >= low && result <= high);
  return result;
}

bool safeId(const std::string& value) {
  return std::all_of(value.begin(), value.end(), [](unsigned char c) {
    return g_ascii_isalnum(c) || c == '_' || c == '-';
  });
}

struct Identity {
  std::string account;
  std::string session;
  std::string generation;

  static Identity read(const Json& row) {
    Identity result{readText(row, "accountId", 128), readText(row, "sessionId", 36),
                    readText(row, "generation", 64)};
    require(g_uuid_string_is_valid(result.session.c_str()) && safeId(result.generation));
    return result;
  }

  bool operator==(const Identity& other) const {
    return account == other.account && session == other.session && generation == other.generation;
  }
};

bool hasElements(std::initializer_list<const char*> names) {
  for (const char* name : names) {
    auto* factory = gst_element_factory_find(name);
    if (!factory) return false;
    gst_object_unref(factory);
  }
  return true;
}

Bytes decodeFrame(const std::string& base64) {
  gsize size = 0;
  auto* raw = g_base64_decode(base64.c_str(), &size);
  Bytes result(g_bytes_new_take(raw, size), g_bytes_unref);
  require(size > 0 && size <= kMaxFrame, "invalid_file_frame");
  std::unique_ptr<char, decltype(&g_free)> normalized(g_base64_encode(raw, size), g_free);
  require(base64 == normalized.get(), "invalid_file_frame");
  return result;
}

void wipe(std::string& bytes) {
  volatile char* destination = bytes.data();
  for (size_t i = 0; i < bytes.size(); ++i) destination[i] = 0;
}

struct TerminalBytes {
  std::string bytes;
  explicit TerminalBytes(std::string_view value) : bytes(value) {}
  ~TerminalBytes() { wipe(bytes); }
};

class Peer {
 public:
  Peer() : loop_(g_main_loop_new(nullptr, false)), asyncOwner_(std::make_shared<AsyncOwner>(this)) {}
  ~Peer() {
    {
      std::lock_guard<std::mutex> lock(asyncOwner_->mutex);
      asyncOwner_->peer = nullptr;
    }
    if (stdinWatch_) g_source_remove(stdinWatch_);
    if (stdoutWatch_) g_source_remove(stdoutWatch_);
    if (offerWatch_) g_source_remove(offerWatch_);
    if (statsWatch_) g_source_remove(statsWatch_);
    if (micWatch_) g_source_remove(micWatch_);
    if (micPollWatch_) g_source_remove(micPollWatch_);
    if (micRestoreWatch_) g_source_remove(micRestoreWatch_);
    if (busWatch_) g_source_remove(busWatch_);
    stopClipboard();
    stopMic();
    if (rtc_) g_signal_handlers_disconnect_by_data(rtc_, this);
    if (audioSrc_) g_signal_handlers_disconnect_by_data(audioSrc_, this);
    for (auto* channel : {file_, motion_, control_, clipboardChannel_, micChannel_, terminalControl_.channel, terminalOutput_.channel}) {
      if (!channel) continue;
      g_signal_handlers_disconnect_by_data(channel, this);
      gst_webrtc_data_channel_close(channel);
      g_object_unref(channel);
    }
    if (inputDevice_) inputDevice_->release();
    if (pipeline_) {
      gst_element_set_state(pipeline_, GST_STATE_NULL);
      gst_object_unref(pipeline_);
    }
    if (videoCanvas_) gst_object_unref(videoCanvas_);
    if (videoScale_) gst_object_unref(videoScale_);
    if (videoEnc_) gst_object_unref(videoEnc_);
    if (videoPad_) gst_object_unref(videoPad_);
    if (audioSrc_) gst_object_unref(audioSrc_);
    if (audioBin_) gst_object_unref(audioBin_);
    if (audioPad_) gst_object_unref(audioPad_);
    if (audioSinkPad_) gst_object_unref(audioSinkPad_);
    if (micSink_) gst_object_unref(micSink_);
    if (micRxBin_) gst_object_unref(micRxBin_);
    if (micTransceiver_) gst_object_unref(micTransceiver_);
    if (rtc_) gst_object_unref(rtc_);
    if (callbackWatch_) g_source_remove(callbackWatch_);
    for (auto& line : output_) if (line.second) wipe(line.first);
    if (terminal_) wipe(input_);
    g_main_loop_unref(loop_);
  }

  int run() {
    std::signal(SIGPIPE, SIG_IGN);
    for (int fd : {STDIN_FILENO, STDOUT_FILENO}) {
      const int flags = fcntl(fd, F_GETFL);
      if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) return 1;
    }
    stdinWatch_ = g_unix_fd_add(STDIN_FILENO, G_IO_IN, onStdin, this);
    g_main_loop_run(loop_);
    return status_;
  }

 private:
  struct AsyncOwner {
    std::mutex mutex;
    Peer* peer = nullptr;
    explicit AsyncOwner(Peer* owner) : peer(owner) {}
  };
  struct RtcStats {
    uint64_t videoPacketsSent = 0;
    uint64_t videoBytesSent = 0;
    uint64_t audioPacketsSent = 0;
    uint64_t audioBytesSent = 0;
    std::optional<double> videoFractionLost;
    std::optional<int> availableOutgoingBitrateBps;
    bool directPath = false;
    std::optional<bool> relayPath;
    std::string videoCodec;
  };
  struct Candidate { guint index; std::string mid; std::string sdp; };
  struct TerminalLane {
    GstWebRTCDataChannel* channel = nullptr;
    bool open = false;
    size_t bytes = 0;
    std::deque<std::shared_ptr<TerminalBytes>> pending;
  };

  void stop(int status) {
    status_ = status;
    finishing_ = true;
    if (output_.empty()) g_main_loop_quit(loop_);
  }

  void fail(const char* code, const Json& request = nullptr) {
    if (finishing_) return;
    finishing_ = true;
    closeTransport();
    if (bound_) emit("peer.error", request, {{"code", code}, {"fatal", true}});
    stop(1);
  }

  void emit(const char* type, const Json& request = nullptr, Json fields = Json::object()) {
    fields.update({{"type", type}, {"requestId", request}, {"version", 1}, {"accountId", identity_.account},
                   {"sessionId", identity_.session}, {"generation", identity_.generation}});
    auto line = fields.dump() + '\n';
    const bool protectedFrame = std::string_view(type) == "peer.terminalAdmission";
    if (protectedFrame) wipe(fields["ticket"].get_ref<std::string&>());
    const auto maxFrames = terminal_ ? nexting::terminal::kTerminalStdoutFrames : kQueueLimit;
    const auto maxBytes = terminal_ ? nexting::terminal::kTerminalStdoutBytes : kBufferLimit;
    if (!nexting::terminal::QueueFits(outputBytes_, output_.size(), line.size(), maxBytes, maxFrames)) {
      if (protectedFrame) wipe(line);
      status_ = 1;
      finishing_ = true;
      g_main_loop_quit(loop_);
      return;
    }
    outputBytes_ += line.size();
    output_.emplace_back(std::move(line), protectedFrame);
    if (!stdoutWatch_) stdoutWatch_ = g_unix_fd_add(STDOUT_FILENO, G_IO_OUT, onStdout, this);
  }

  static gboolean onStdout(gint fd, GIOCondition condition, gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    if (!(condition & (G_IO_HUP | G_IO_ERR))) {
      size_t budget = 512 * 1024;
      while (!self.output_.empty() && budget > 0) {
        auto& [line, protectedFrame] = self.output_.front();
        const auto size = std::min(budget, line.size() - self.outputOffset_);
        const auto written = write(fd, line.data() + self.outputOffset_, size);
        if (written < 0 && errno == EINTR) continue;
        if (written < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return G_SOURCE_CONTINUE;
        if (written <= 0) break;
        self.outputOffset_ += written;
        self.outputBytes_ -= written;
        budget -= written;
        if (self.outputOffset_ == line.size()) {
          if (protectedFrame) wipe(line);
          self.output_.pop_front();
          self.outputOffset_ = 0;
        }
      }
      if (budget == 0 && !self.output_.empty()) return G_SOURCE_CONTINUE;
      if (self.output_.empty() && !self.finishing_) {
        self.stdoutWatch_ = 0;
        return G_SOURCE_REMOVE;
      }
    }
    if (!self.output_.empty()) self.status_ = 1;
    self.stdoutWatch_ = 0;
    g_main_loop_quit(self.loop_);
    return G_SOURCE_REMOVE;
  }

  static gboolean onStdin(gint fd, GIOCondition condition, gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    std::array<char, 32 * 1024> chunk{};
    size_t budget = 512 * 1024;
    while (!self.finishing_ && budget > 0) {
      const auto size = read(fd, chunk.data(), std::min(chunk.size(), budget));
      if (size < 0 && errno == EINTR) continue;
      if (size < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) && !(condition & G_IO_HUP)) {
        return G_SOURCE_CONTINUE;
      }
      if (size <= 0) {
        // EOF means the owning application disappeared. Drop capture immediately.
        self.status_ = size < 0 ? 1 : 0;
        g_main_loop_quit(self.loop_);
        self.stdinWatch_ = 0;
        return G_SOURCE_REMOVE;
      }
      budget -= size;
      std::string_view remaining(chunk.data(), size);
      while (!remaining.empty() && !self.finishing_) {
        const auto end = remaining.find('\n');
        const auto fragment = remaining.substr(0, end);
        if (self.input_.size() + fragment.size() > kLineLimit) {
          self.fail("invalid_message");
          break;
        }
        self.input_.append(fragment);
        if (end == std::string_view::npos) break;
        self.command();
        if (self.terminal_) wipe(self.input_);
        self.input_.clear();
        remaining.remove_prefix(end + 1);
      }
    }
    if (!self.finishing_) return G_SOURCE_CONTINUE;
    self.stdinWatch_ = 0;
    return G_SOURCE_REMOVE;
  }

  // GStreamer emits from several threads. Only the GLib owner mutates peer state.
  void post(std::function<void(Peer&)> work, size_t bytes = 0, bool optional = false) {
    std::lock_guard<std::mutex> lock(callbackMutex_);
    const auto maxFrames = terminal_ ? nexting::terminal::kTerminalInboxFrames : kCallbackQueueLimit;
    const auto maxBytes = terminal_ ? nexting::terminal::kTerminalInboxBytes : kCallbackBufferLimit;
    // Leave space for session control and input when clipboard traffic backs up.
    if (optional && !nexting::terminal::QueueFits(
          callbackBytes_, callbacks_.size(), bytes, maxBytes / 2, maxFrames / 2)) return;
    if (!nexting::terminal::QueueFits(callbackBytes_, callbacks_.size(), bytes, maxBytes, maxFrames)) {
      callbackOverflow_ = true;
    } else {
      callbackBytes_ += bytes;
      callbacks_.emplace_back(std::move(work), bytes);
    }
    if (!callbackWatch_) callbackWatch_ = g_idle_add_full(G_PRIORITY_DEFAULT, onCallbacks, this, nullptr);
  }

  static gboolean onCallbacks(gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    for (int i = 0; i < 32; ++i) {
      std::function<void(Peer&)> work;
      bool overflow;
      {
        std::lock_guard<std::mutex> lock(self.callbackMutex_);
        overflow = self.callbackOverflow_;
        if (self.callbacks_.empty() || self.finishing_ || overflow) {
          self.callbackWatch_ = 0;
        } else {
          work = std::move(self.callbacks_.front().first);
          self.callbackBytes_ -= self.callbacks_.front().second;
          self.callbacks_.pop_front();
        }
      }
      if (overflow) self.fail("event_queue_full");
      if (!work) return G_SOURCE_REMOVE;
      try {
        work(self);
      } catch (const ProtocolError& error) {
        self.fail(error.what());
      } catch (const std::exception&) {
        self.fail("terminal_protocol");
      }
    }
    return G_SOURCE_CONTINUE;
  }

  bool isAudioObject(GstObject* src) const {
    if (!src || !audioBin_) return false;
    return src == GST_OBJECT(audioBin_) || gst_object_has_as_ancestor(src, GST_OBJECT(audioBin_));
  }

  bool isMicObject(GstObject* src) const {
    if (!src) return false;
    std::lock_guard<std::mutex> lock(micRxMutex_);
    if (!micRxBin_) return false;
    return src == GST_OBJECT(micRxBin_) || gst_object_has_as_ancestor(src, GST_OBJECT(micRxBin_));
  }

  static gboolean onBus(GstBus*, GstMessage* message, gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    if (GST_MESSAGE_TYPE(message) == GST_MESSAGE_ERROR || GST_MESSAGE_TYPE(message) == GST_MESSAGE_EOS) {
      if (self.isAudioObject(GST_MESSAGE_SRC(message))) {
        self.degradeAudio("audio_capture_failed");
        return G_SOURCE_CONTINUE;
      }
      if (self.isMicObject(GST_MESSAGE_SRC(message))) {
        self.degradeMic();
        return G_SOURCE_CONTINUE;
      }
      self.fail("native_pipeline_failed");
    }
    return G_SOURCE_CONTINUE;
  }

  void command() {
    Json request = nullptr;
    try {
      auto row = parseOwnerInput();
      struct WipeTicket {
        Json& row;
        ~WipeTicket() {
          if (row.is_object() && row.contains("ticket") && row["ticket"].is_string()) {
            wipe(row["ticket"].get_ref<std::string&>());
          }
        }
      } wipeTicket{row};
      require(row.is_object() && row.contains("version") && row["version"].is_number_integer() &&
              row["version"] == 1, "unsupported_version");
      const auto identity = Identity::read(row);
      require(!bound_ || identity == identity_, "identity_mismatch");
      const auto type = readText(row, "type", 64);
      if (type == "peer.fileSend") {
        require(created_ && !terminal_ && row.at("requestId").is_null());
        sendFile(readText(row, "base64", kMaxBase64));
        return;
      }
      const auto id = readText(row, "requestId", 64);
      require(safeId(id) && requests_.insert(id).second);
      if (requestOrder_.size() >= 4096) {
        requests_.erase(requestOrder_.front());
        requestOrder_.pop_front();
      }
      requestOrder_.push_back(id);
      request = id;
      if (!bound_) {
        require(type == "peer.create");
        identity_ = identity;
        bound_ = true;
        create(row, request);
      } else if (type == "peer.close") {
        closeTransport();
        emit("peer.closed", request);
        stop(0);
      } else {
        require(created_, "invalid_state");
        if (type == "peer.offer") beginOffer(row, request);
        else if (type == "peer.answer" && terminal_ && !hosting_) makeDescription(request, false);
        else if (type == "peer.setDescription") setDescription(row, request);
        else if (type == "peer.addCandidate") addCandidate(row, request);
        else if (type == "peer.inputGate" && !fileOnly_ && !terminal_ && !micOnly_) {
          const auto epoch = readInteger(row, "inputEpoch", 1, kSafeInteger);
          require(epoch >= inputEpoch_, "input_epoch_mismatch");
          if (epoch > inputEpoch_) {
            invalidateInput("input_epoch_changed", false);
            inputEpoch_ = epoch;
            inputConsumed_ = false;
          }
          refreshInput(false);
          emit("peer.inputConfigured", request, {{"inputEpoch", epoch}, {"ready", inputReady_}});
        } else if (type == "peer.micControl") {
          if (micEnabled_) {
            handleMicControl(row, request);
          } else {
            const auto action = readText(row, "action", 32);
            emit("peer.micControlApplied", request, {{"action", action}, {"applied", false}});
          }
        } else if (terminal_ && type.rfind("peer.terminal", 0) == 0) {
          require(terminalReady_, "terminal_channel_closed");
          terminal_->fromOwner(type, row, request);
        } else require(false);
      }
    } catch (const ProtocolError& error) {
      fail(error.what(), request);
    } catch (const std::exception&) {
      fail(terminal_ ? "terminal_protocol" : "invalid_message", request);
    }
  }

  Json parseOwnerInput() {
    std::vector<std::set<std::string>> keys;
    return Json::parse(input_, [&](int depth, Json::parse_event_t event, Json& value) {
      require(depth <= 16);
      if (event == Json::parse_event_t::object_start) keys.emplace_back();
      else if (event == Json::parse_event_t::key) {
        require(!keys.empty() && keys.back().insert(value.get<std::string>()).second);
      } else if (event == Json::parse_event_t::object_end) keys.pop_back();
      return true;
    });
  }

  void closeTransport() {
    // Revoke the portal session before acknowledging the caller's close.
    if (statsWatch_) g_source_remove(std::exchange(statsWatch_, 0u));
    {
      std::lock_guard<std::mutex> lock(asyncOwner_->mutex);
      asyncOwner_->peer = nullptr;
    }
    stopClipboard();
    stopMic();
    if (inputDevice_) inputDevice_->release();
    inputDevice_.reset();
    inputReady_ = false;
    terminalReady_ = false;
    if (terminal_) terminal_->stop();
    terminalControl_.pending.clear();
    terminalOutput_.pending.clear();
    if (audioSrc_) g_signal_handlers_disconnect_by_data(audioSrc_, this);
    audioPendingStop_ = false;
    audioDegraded_.store(true, std::memory_order_release);
    if (pipeline_) gst_element_set_state(pipeline_, GST_STATE_NULL);
    portal_.reset();
  }

  void configureIce(const Json& servers) {
    require(servers.is_array() && servers.size() <= 8);
    bool stun = false;
    size_t count = 0;
    for (const auto& server : servers) {
      const auto& urls = server.at("urls");
      require(urls.is_array() && !urls.empty());
      for (const auto& value : urls) {
        require(++count <= 8 && value.is_string());
        const auto url = value.get<std::string>();
        require(url.size() <= 2048);
        const auto colon = url.find(':');
        require(colon != std::string::npos && colon + 1 < url.size());
        const auto scheme = url.substr(0, colon);
        auto host = url.substr(colon + 1);
        if (host.rfind("//", 0) == 0) host.erase(0, 2);
        require(!host.empty() && host.find_first_of("@/#%\\ \t\r\n") == std::string::npos &&
                host.find('\0') == std::string::npos, "invalid_ice_server");
        if (scheme == "stun") {
          if (!stun) g_object_set(rtc_, "stun-server", ("stun://" + host).c_str(), nullptr);
          stun = true;
        } else if (scheme == "turn" || scheme == "turns") {
          const auto user = readText(server, "username", 512, true);
          const auto credential = readText(server, "credential", 2048, true);
          std::unique_ptr<char, decltype(&g_free)> escapedUser(g_uri_escape_string(user.c_str(), nullptr, false), g_free);
          std::unique_ptr<char, decltype(&g_free)> escapedPassword(g_uri_escape_string(credential.c_str(), nullptr, false), g_free);
          const auto uri = scheme + "://" + escapedUser.get() + ":" + escapedPassword.get() + "@" + host;
          gboolean accepted = false;
          g_signal_emit_by_name(rtc_, "add-turn-server", uri.c_str(), &accepted);
          require(accepted, "invalid_ice_server");
        } else require(false, "unsupported_ice_server");
      }
    }
  }

  void create(const Json& row, const Json& request) {
    const auto role = readText(row, "role", 16);
    const auto purpose = row.value("purpose", "");
    hosting_ = role == "host";
    fileOnly_ = purpose == "files";
    micOnly_ = purpose == "mic";
    const bool terminal = purpose == "terminal";
    require(hosting_ || (terminal && role == "controller"), "unsupported_role");
    require(!row.contains("purpose") || terminal || fileOnly_ || micOnly_, "unsupported_purpose");
    if (terminal || fileOnly_ || micOnly_) {
      for (const char* key : {"capture", "input", "audio", "clipboard", "file"}) require(!row.contains(key));
    }
    if (terminal || fileOnly_) {
      require(!row.contains("mic") && !row.contains("autoSwitchDefaultInput"));
    }
    if (terminal) {
      require(getuid() != 0 && getuid() == geteuid() && getgid() == getegid() &&
              prctl(PR_SET_DUMPABLE, 0) == 0, "terminal_protocol");
      terminal_ = std::make_unique<TerminalWire>(hosting_, identity_.account, readText(row, "hostId", 128),
          identity_.session, [this](std::string_view channel, std::string_view packet) { sendTerminal(channel, packet); },
          [this](const char* type, const Json& request, Json fields) { emit(type, request, std::move(fields)); },
          [this] {
            terminalOutput_.pending.clear();
            terminalOutput_.bytes = 0;
          },
          [this] { fail("terminal_protocol"); });
    } else require(!row.contains("hostId"));
    if (row.contains("audio")) require(row["audio"].is_boolean());
    if (row.contains("mic")) require(row["mic"].is_boolean());
    if (row.contains("autoSwitchDefaultInput")) require(row["autoSwitchDefaultInput"].is_boolean());
    audioRequested_ = row.value("audio", false);
    clipboardRequested_ = row.value("clipboard", false);
    micEnabled_ = micOnly_ || row.value("mic", false);
    const bool autoSwitchDefaultInput = row.value("autoSwitchDefaultInput", true);
    const bool file = fileOnly_ || row.value("file", false);
    const auto supported = peerCapabilities();
    require(fileOnly_ || terminal || micOnly_ ? supported.files : supported.video, "native_dependencies_unavailable");
    Json receipt{{"transportReady", false}};
    int fps = 0;
    bool allowInput = false;
    if (fileOnly_ || terminal || micOnly_) {
      receipt["purpose"] = purpose;
    } else {
      const auto& capture = row.at("capture");
      require(capture.is_object());
      for (auto it = capture.begin(); it != capture.end(); ++it) {
        require(it.key() == "fps" || it.key() == "qualityPreset" || it.key() == "viewportLongestEdge");
      }
      fps = static_cast<int>(readInteger(capture, "fps", 1, 60));
      captureFps_ = fps;
      if (capture.contains("qualityPreset")) {
        const auto parsed = nexting::video_adaptive::ParsePreset(readText(capture, "qualityPreset", 32));
        require(parsed.has_value());
        initialPreset_ = *parsed;
      }
      if (capture.contains("viewportLongestEdge")) {
        initialViewportLongestEdge_ = static_cast<int>(readInteger(
            capture, "viewportLongestEdge",
            nexting::video_adaptive::kMinWireViewportEdge,
            nexting::video_adaptive::kMaxWireViewportEdge));
      }
      if (row.contains("input")) {
        const auto& input = row.at("input");
        inputEpoch_ = readInteger(input, "inputEpoch", 1, kSafeInteger);
        allowInput = input.at("inputApproved").get<bool>();
      }
    }

    // Verify ICE configuration before opening the permission dialog.
    pipeline_ = gst_pipeline_new(nullptr);
    require(pipeline_ != nullptr, "native_initialize_failed");
    auto* element = gst_element_factory_make("webrtcbin", "peer");
    require(element != nullptr, "native_initialize_failed");
    if (!gst_bin_add(GST_BIN(pipeline_), element)) {
      gst_object_unref(element);
      throw ProtocolError("native_initialize_failed");
    }
    rtc_ = GST_ELEMENT(gst_object_ref(element));
    g_object_set(rtc_, "bundle-policy", GST_WEBRTC_BUNDLE_POLICY_MAX_BUNDLE, nullptr);
    configureIce(row.at("iceServers"));
    if (!fileOnly_ && !terminal && !micOnly_) {
      PortalStream stream;
      try {
        portal_ = std::make_unique<PortalSession>();
        stream = portal_->start(allowInput, clipboardRequested_);
        portal_->onFailure([this] {
          post([](Peer& peer) { peer.fail("portal_session_closed"); });
        });
        portal_->onInputIdle([this] { refreshInput(true); });
      } catch (const std::runtime_error& error) {
        throw ProtocolError(error.what());
      }
      receipt["capture"] = captureReceipt(stream);
      if (allowInput) {
        inputDevice_ = std::make_unique<PortalInput>(
            *portal_, stream, kDisplayId, identity_.session, identity_.generation);
        receipt["capture"]["inputSupported"] = true;
        receipt["capture"]["inputEpoch"] = inputEpoch_;
      }
      const int initialHostEdge = std::max(stream.width, stream.height);
      videoAdaptive_ = nexting::video_adaptive::ProgressiveAdaptivePolicy(
          initialPreset_,
          initialHostEdge > 0 ? std::optional<int>(initialHostEdge) : std::nullopt,
          initialViewportLongestEdge_);
      addVideo(stream);
    }
    auto* bus = gst_element_get_bus(pipeline_);
    busWatch_ = gst_bus_add_watch(bus, onBus, this);
    gst_object_unref(bus);
    g_signal_connect(rtc_, "on-ice-candidate", G_CALLBACK(onIce), this);
    g_signal_connect(rtc_, "notify::connection-state", G_CALLBACK(onState), this);
    if (micEnabled_) {
      setupMicTransceiverAndPipeline(supported.mic, autoSwitchDefaultInput);
    }

    // webrtcbin opens for data-channel creation in READY, before local SDP.
    require(gst_element_set_state(pipeline_, GST_STATE_READY) != GST_STATE_CHANGE_FAILURE, "native_initialize_failed");
    if (terminal) {
      if (hosting_) {
        terminalControl_.channel = createChannel(kTerminalControl, true);
        terminalOutput_.channel = createChannel(kTerminalOutput, true);
        listenTerminal(terminalControl_.channel);
        listenTerminal(terminalOutput_.channel);
      } else {
        g_signal_connect(rtc_, "prepare-data-channel", G_CALLBACK(onPrepareTerminal), this);
        g_signal_connect(rtc_, "on-data-channel", G_CALLBACK(onAdoptTerminal), this);
      }
    } else if (!fileOnly_ && !micOnly_) {
      control_ = createChannel("control", true);
      motion_ = createChannel("motion", false);
      for (auto* channel : {control_, motion_}) {
        g_signal_connect(channel, "on-open", G_CALLBACK(onInputOpen), this);
        g_signal_connect(channel, "on-close", G_CALLBACK(onInputClose), this);
        g_signal_connect(channel, "on-message-data", G_CALLBACK(onInputData), this);
        g_signal_connect(channel, "on-message-string", G_CALLBACK(onInputString), this);
      }
    }
    if (micEnabled_) {
      attachMicChannel();
    }
    if (clipboardRequested_ && portal_ && portal_->clipboardGranted()) {
      clipboardChannel_ = createChannel(nexting::clipboard::kChannelLabel, true);
      clipboard_ = std::make_unique<ClipboardHost>(portal_->clipboardConnection(), portal_->clipboardSession(),
          [this] { tickClipboard(); });
      g_signal_connect(clipboardChannel_, "on-open", G_CALLBACK(onClipboardOpen), this);
      g_signal_connect(clipboardChannel_, "on-close", G_CALLBACK(onClipboardClose), this);
      g_signal_connect(clipboardChannel_, "on-error", G_CALLBACK(onClipboardError), this);
      g_signal_connect(clipboardChannel_, "on-message-data", G_CALLBACK(onClipboardData), this);
      g_signal_connect(clipboardChannel_, "on-message-string", G_CALLBACK(onClipboardString), this);
    }
    if (file) {
      file_ = createChannel("file", true);
      g_object_set(file_, "buffered-amount-low-threshold", kFileLow, nullptr);
      g_signal_connect(file_, "on-open", G_CALLBACK(onFileOpen), this);
      g_signal_connect(file_, "on-close", G_CALLBACK(onFileClose), this);
      g_signal_connect(file_, "on-error", G_CALLBACK(onFileError), this);
      g_signal_connect(file_, "on-buffered-amount-low", G_CALLBACK(onFileDrain), this);
      g_signal_connect(file_, "on-message-data", G_CALLBACK(onFileMessage), this);
    }
    require(gst_element_set_state(pipeline_, GST_STATE_PLAYING) != GST_STATE_CHANGE_FAILURE, "native_pipeline_failed");
    if (audioRequested_ && !fileOnly_ && !terminal && !micOnly_) {
      addAudio();
    }
    if (!fileOnly_ && !terminal && !micOnly_) {
      statsWatch_ = g_timeout_add_seconds(1, onStatsTick, this);
    }
    if (micEnabled_) {
      micWatch_ = g_timeout_add(250, onMicWatch, this);
      micPollWatch_ = g_timeout_add(1500, onMicPoll, this);
    }
    created_ = true;
    emit("peer.created", request, std::move(receipt));
    if (clipboardRequested_) emitClipboard();
    if (audioRequested_ && !fileOnly_ && !terminal && !micOnly_) emitAudio(0, 0, true);
    if (micEnabled_) emitMicState();
  }

  static bool isMonitorDevice(const char* name) {
    if (!name || !*name) return false;
    const std::string_view view(name);
    constexpr std::string_view suffix = ".monitor";
    return view.size() > suffix.size() && view.substr(view.size() - suffix.size()) == suffix;
  }

  static std::optional<std::string> resolveDefaultMonitorDevice() {
    auto* monitor = gst_device_monitor_new();
    if (!monitor) return std::nullopt;
    gst_device_monitor_add_filter(monitor, "Audio/Sink", nullptr);
    if (!gst_device_monitor_start(monitor)) {
      gst_object_unref(monitor);
      return std::nullopt;
    }
    std::optional<std::string> fallback;
    std::optional<std::string> preferred;
    bool hasAnySink = false;
    GList* devices = gst_device_monitor_get_devices(monitor);
    for (GList* it = devices; it != nullptr; it = it->next) {
      auto* dev = GST_DEVICE(it->data);
      hasAnySink = true;
      auto* props = gst_device_get_properties(dev);
      if (!props) continue;
      const char* nodeName = gst_structure_get_string(props, "node.name");
      gboolean isDefault = FALSE;
      gst_structure_get_boolean(props, "is-default", &isDefault);
      if (nodeName && *nodeName) {
        std::string candidate(nodeName);
        if (!isMonitorDevice(candidate.c_str())) candidate += ".monitor";
        if (isDefault && !preferred) preferred = std::move(candidate);
        else if (!fallback) fallback = std::move(candidate);
      }
      gst_structure_free(props);
    }
    g_list_free_full(devices, gst_object_unref);
    gst_device_monitor_stop(monitor);
    gst_object_unref(monitor);
    if (preferred) return preferred;
    if (fallback) return fallback;
    if (hasAnySink) return std::string("@DEFAULT_MONITOR@");
    return std::nullopt;
  }

  void addAudio() noexcept {
    audioCaptureMode_ = "none";
    audioState_ = "failed";
    audioError_ = "audio_setup_failed";
    try {
      if (!peerCapabilities().audio) {
        audioError_ = "audio_dependencies_unavailable";
        return;
      }
      const auto monitor = resolveDefaultMonitorDevice();
      if (!monitor) {
        audioError_ = "audio_monitor_unavailable";
        return;
      }
      const char* desc =
          "pulsesrc name=audiosrc provide-clock=false client-name=Nexting latency-time=10000 buffer-time=120000"
          " ! audioconvert ! audioresample"
          " ! audio/x-raw,format=S16LE,channels=1,rate=48000"
          " ! capsfilter name=audiopcm"
          " ! opusenc bitrate=64000 inband-fec=true"
          " ! rtpopuspay pt=111";
      GError* error = nullptr;
      auto* bin = gst_parse_bin_from_description(desc, true, &error);
      if (error) g_error_free(error);
      if (!bin) return;
      gst_element_set_name(bin, "audio");
      auto* src = gst_bin_get_by_name(GST_BIN(bin), "audiosrc");
      auto* pcm = gst_bin_get_by_name(GST_BIN(bin), "audiopcm");
      if (!src || !pcm) {
        if (src) gst_object_unref(src);
        if (pcm) gst_object_unref(pcm);
        gst_object_unref(bin);
        return;
      }
      g_object_set(src, "device", monitor->c_str(), nullptr);
      // Probe READY before attaching so an unreachable PulseAudio/PipeWire server never fails video.
      if (gst_element_set_state(bin, GST_STATE_READY) == GST_STATE_CHANGE_FAILURE) {
        gst_element_set_state(bin, GST_STATE_NULL);
        gst_object_unref(src);
        gst_object_unref(pcm);
        gst_object_unref(bin);
        return;
      }
      if (!gst_bin_add(GST_BIN(pipeline_), bin)) {
        gst_element_set_state(bin, GST_STATE_NULL);
        gst_object_unref(src);
        gst_object_unref(pcm);
        gst_object_unref(bin);
        return;
      }
      auto* sink = gst_element_request_pad_simple(rtc_, "sink_%u");
      auto* outPad = gst_element_get_static_pad(bin, "src");
      const bool linked = sink && outPad && gst_pad_link(outPad, sink) == GST_PAD_LINK_OK;
      if (!linked) {
        if (sink) {
          gst_element_release_request_pad(rtc_, sink);
          gst_object_unref(sink);
        }
        if (outPad) gst_object_unref(outPad);
        gst_element_set_locked_state(bin, TRUE);
        gst_element_set_state(bin, GST_STATE_NULL);
        gst_bin_remove(GST_BIN(pipeline_), bin);
        gst_object_unref(src);
        gst_object_unref(pcm);
        return;
      }
      // Separate MediaStream ID ("screen-audio") so receivers never lip-sync video to audio jitter.
      g_object_set(sink, "msid", "screen-audio", nullptr);
      GstWebRTCRTPTransceiver* transceiver = nullptr;
      g_object_get(sink, "transceiver", &transceiver, nullptr);
      if (transceiver) {
        g_object_set(transceiver, "direction", GST_WEBRTC_RTP_TRANSCEIVER_DIRECTION_SENDONLY, nullptr);
        gst_object_unref(transceiver);
      }
      auto* pcmPad = gst_element_get_static_pad(pcm, "src");
      gst_object_unref(pcm);
      if (!pcmPad) {
        gst_pad_unlink(outPad, sink);
        gst_element_release_request_pad(rtc_, sink);
        gst_object_unref(sink);
        gst_object_unref(outPad);
        gst_element_set_locked_state(bin, TRUE);
        gst_element_set_state(bin, GST_STATE_NULL);
        gst_bin_remove(GST_BIN(pipeline_), bin);
        gst_object_unref(src);
        return;
      }
      audioBin_ = GST_ELEMENT(gst_object_ref(bin));
      audioSrc_ = src;
      audioPad_ = outPad;
      audioSinkPad_ = sink;
      audioStopped_ = false;
      audioPendingStop_ = false;
      audioBinRemoved_ = false;
      audioDegraded_.store(false, std::memory_order_release);
      audioMonitorVerified_.store(false, std::memory_order_release);
      g_signal_connect(audioSrc_, "notify::current-device", G_CALLBACK(onAudioDeviceChanged), this);
      gst_pad_add_probe(pcmPad, GST_PAD_PROBE_TYPE_BUFFER, onAudioPcmBuffer, this, nullptr);
      gst_object_unref(pcmPad);
      audioState_ = "starting";
      audioCaptureMode_ = "endpoint";
      audioError_ = "none";
      if (!gst_element_sync_state_with_parent(bin)) {
        degradeAudio("audio_setup_failed");
        return;
      }
    } catch (...) {
      audioState_ = "failed";
      audioCaptureMode_ = "none";
      audioError_ = "audio_setup_failed";
    }
  }

  static void onAudioDeviceChanged(GObject* src, GParamSpec*, gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    gchar* raw = nullptr;
    g_object_get(src, "current-device", &raw, nullptr);
    std::unique_ptr<gchar, decltype(&g_free)> device(raw, g_free);
    if (!device || !*device) return;
    if (isMonitorDevice(device.get())) {
      self.audioMonitorVerified_.store(true, std::memory_order_release);
    } else {
      self.audioMonitorVerified_.store(false, std::memory_order_release);
      self.audioDegraded_.store(true, std::memory_order_release);
      self.post([](Peer& peer) { peer.degradeAudio("audio_monitor_required"); });
    }
  }

  static GstPadProbeReturn onAudioPcmBuffer(GstPad*, GstPadProbeInfo* info, gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    if (self.audioDegraded_.load(std::memory_order_acquire)) return GST_PAD_PROBE_DROP;
    if (!self.audioMonitorVerified_.load(std::memory_order_acquire)) {
      gchar* raw = nullptr;
      g_object_get(self.audioSrc_, "current-device", &raw, nullptr);
      std::unique_ptr<gchar, decltype(&g_free)> device(raw, g_free);
      if (!device || !*device) return GST_PAD_PROBE_DROP;
      if (!isMonitorDevice(device.get())) {
        self.audioDegraded_.store(true, std::memory_order_release);
        self.post([](Peer& peer) { peer.degradeAudio("audio_monitor_required"); });
        return GST_PAD_PROBE_DROP;
      }
      self.audioMonitorVerified_.store(true, std::memory_order_release);
    }
    auto* buffer = GST_PAD_PROBE_INFO_BUFFER(info);
    if (!buffer) return GST_PAD_PROBE_OK;
    GstMapInfo map{};
    if (gst_buffer_map(buffer, &map, GST_MAP_READ)) {
      const size_t samples = map.size / sizeof(int16_t);
      const auto* pcm = reinterpret_cast<const int16_t*>(map.data);
      size_t offset = 0;
      while (offset < samples) {
        const size_t chunk = std::min(nexting::audio::kSamples, samples - offset);
        self.audioCapturedFrames_.fetch_add(1, std::memory_order_seq_cst);
        if (nexting::audio::Audible(pcm + offset, chunk)) {
          self.audioAudibleFrames_.fetch_add(1, std::memory_order_seq_cst);
        }
        offset += chunk;
      }
      gst_buffer_unmap(buffer, &map);
    }
    return GST_PAD_PROBE_OK;
  }

  void finishAudioStop() {
    audioPendingStop_ = false;
    if (audioSrc_) g_signal_handlers_disconnect_by_data(audioSrc_, this);
    if (audioBin_ && !audioBinRemoved_) {
      audioBinRemoved_ = true;
      gst_element_set_locked_state(audioBin_, TRUE);
      gst_element_set_state(audioBin_, GST_STATE_NULL);
      if (pipeline_) gst_bin_remove(GST_BIN(pipeline_), audioBin_);
      // Keep audioBin_ referenced until ~Peer() so stale GstBus ERROR/EOS messages
      // from audio child elements still match isAudioObject() instead of failing video.
    }
    if (audioSrc_) gst_object_unref(std::exchange(audioSrc_, nullptr));
    if (audioPad_) gst_object_unref(std::exchange(audioPad_, nullptr));
  }

  void degradeAudio(const char* errorCode) {
    audioDegraded_.store(true, std::memory_order_release);
    if (audioStopped_) return;
    audioStopped_ = true;
    audioState_ = "failed";
    audioCaptureMode_ = "none";
    audioError_ = errorCode;
    if (audioSrc_) g_signal_handlers_disconnect_by_data(audioSrc_, this);
    if (localMids_.empty()) {
      // Pre-offer teardown: unlink and release webrtcbin's request pad before NULLing audioBin_
      // so a blocked pulsesrc thread is flushed and create-offer emits a clean video-only SDP.
      if (audioSinkPad_) {
        GstWebRTCRTPTransceiver* transceiver = nullptr;
        g_object_get(audioSinkPad_, "transceiver", &transceiver, nullptr);
        if (transceiver) {
          g_object_set(transceiver, "direction", GST_WEBRTC_RTP_TRANSCEIVER_DIRECTION_NONE, nullptr);
          gst_object_unref(transceiver);
        }
        if (audioPad_) gst_pad_unlink(audioPad_, audioSinkPad_);
        if (rtc_) gst_element_release_request_pad(rtc_, audioSinkPad_);
        gst_object_unref(std::exchange(audioSinkPad_, nullptr));
      }
      finishAudioStop();
    } else {
      // Post-offer teardown: preserve negotiated m-lines, avoid FLUSH_START on the shared bundle
      // transport (which stalls video), and defer NULLing audioBin_ until ICE connects or close.
      if (audioPad_ && audioSinkPad_) gst_pad_unlink(audioPad_, audioSinkPad_);
      if (connected_) finishAudioStop();
      else audioPendingStop_ = true;
    }
    if (created_ && !finishing_ && !fileOnly_ && !terminal_) {
      emitAudio(lastAudioPacketsSent_, lastAudioBytesSent_, true);
    }
  }

  void emitAudio(uint64_t packetsSent, uint64_t bytesSent, bool force = false) {
    lastAudioPacketsSent_ = packetsSent;
    lastAudioBytesSent_ = bytesSent;
    const auto counts = nexting::audio::ReadFrameCounts(audioCapturedFrames_, audioAudibleFrames_);
    if (audioRequested_ && audioState_ == "starting" && counts.total > 0 && !audioDegraded_.load(std::memory_order_acquire)) {
      audioState_ = "running";
    }
    Json event{
        {"state", audioRequested_ ? audioState_ : "disabled"},
        {"captureMode", audioRequested_ ? audioCaptureMode_ : "none"},
        {"error", audioRequested_ ? audioError_ : "none"},
        {"capturedFrames", counts.total},
        {"audibleFrames", counts.audible},
        {"packetsSent", packetsSent},
        {"bytesSent", bytesSent},
        {"decodedFrames", 0},
        {"decodedAudibleFrames", 0},
    };
    if (force || event != audioReceipt_) {
      audioReceipt_ = event;
      emit("peer.audio", nullptr, std::move(event));
    }
  }

  void addVideo(const PortalStream& stream) {
    // The portal's dimensions are logical coordinates. Do not use them as a
    // hard PipeWire format requirement, especially with fractional scaling.
    const int captureFd = dup(stream.fd);
    require(captureFd >= 0, "pipewire_fd_unavailable");
    const auto initialTarget = videoAdaptive_.CurrentTarget();
    const int initialFps = std::clamp(std::min(captureFps_, initialTarget.targetFps), 1, 60);
    const int initialBitrateKbps = std::clamp(initialTarget.maxBitrateBps / 1000, 300, 30000);
    const auto desc = "pipewiresrc fd=" + std::to_string(captureFd) + " path=" + std::to_string(stream.node) +
        " keepalive-time=250"
        " ! queue max-size-buffers=2 max-size-bytes=0 max-size-time=0 leaky=downstream"
        " ! videorate name=canvas drop-only=true max-rate=" + std::to_string(initialFps) +
        " ! videoscale ! capsfilter name=scale"
        " ! videoconvert ! video/x-raw,format=I420"
        " ! x264enc name=enc tune=zerolatency speed-preset=ultrafast threads=2 bitrate=" +
        std::to_string(initialBitrateKbps) + " key-int-max=" + std::to_string(initialFps * 2) +
        " ! video/x-h264,profile=constrained-baseline"
        " ! rtph264pay pt=96 config-interval=-1 aggregate-mode=zero-latency";
    GError* error = nullptr;
    auto* video = gst_parse_bin_from_description(desc.c_str(), true, &error);
    if (!video || error) {
      if (video) gst_object_unref(video);
      if (error) g_error_free(error);
      close(captureFd);
      throw ProtocolError("native_video_unavailable");
    }
    if (!gst_bin_add(GST_BIN(pipeline_), video)) {
      gst_object_unref(video);
      close(captureFd);
      throw ProtocolError("native_video_unavailable");
    }
    auto* sink = gst_element_request_pad_simple(rtc_, "sink_%u");
    videoPad_ = gst_element_get_static_pad(video, "src");
    const bool linked = sink && videoPad_ && gst_pad_link(videoPad_, sink) == GST_PAD_LINK_OK;
    if (linked) {
      g_object_set(sink, "msid", "screen", nullptr);
      GstWebRTCRTPTransceiver* transceiver = nullptr;
      g_object_get(sink, "transceiver", &transceiver, nullptr);
      if (transceiver) {
        g_object_set(transceiver, "direction", GST_WEBRTC_RTP_TRANSCEIVER_DIRECTION_SENDONLY, nullptr);
        gst_object_unref(transceiver);
      }
    }
    if (sink) gst_object_unref(sink);
    require(linked, "native_video_unavailable");
    videoCanvas_ = gst_bin_get_by_name(GST_BIN(video), "canvas");
    videoScale_ = gst_bin_get_by_name(GST_BIN(video), "scale");
    videoEnc_ = gst_bin_get_by_name(GST_BIN(video), "enc");
    require(videoCanvas_ != nullptr && videoScale_ != nullptr && videoEnc_ != nullptr, "native_video_unavailable");
    lastAppliedFps_ = initialFps;
    lastAppliedBitrateKbps_ = initialBitrateKbps;
    auto* canvasPad = gst_element_get_static_pad(videoCanvas_, "src");
    auto* encPad = gst_element_get_static_pad(videoEnc_, "src");
    require(canvasPad != nullptr && encPad != nullptr, "native_video_unavailable");
    gst_pad_add_probe(canvasPad, GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM, onVideoCaps, this, nullptr);
    gst_pad_add_probe(canvasPad, GST_PAD_PROBE_TYPE_BUFFER, onCapturedVideoFrame, this, nullptr);
    gst_pad_add_probe(encPad, GST_PAD_PROBE_TYPE_BUFFER, onEncodedVideoFrame, this, nullptr);
    gst_pad_add_probe(videoPad_, GST_PAD_PROBE_TYPE_BUFFER, onFirstPacket, this, nullptr);
    gst_object_unref(canvasPad);
    gst_object_unref(encPad);
  }

  static GstPadProbeReturn onCapturedVideoFrame(GstPad*, GstPadProbeInfo*, gpointer data) {
    static_cast<Peer*>(data)->capturedVideoFrames_.fetch_add(1, std::memory_order_relaxed);
    return GST_PAD_PROBE_OK;
  }

  static GstPadProbeReturn onEncodedVideoFrame(GstPad*, GstPadProbeInfo*, gpointer data) {
    static_cast<Peer*>(data)->encodedVideoFrames_.fetch_add(1, std::memory_order_relaxed);
    return GST_PAD_PROBE_OK;
  }

  void applyVideoTarget(const nexting::video_adaptive::SenderTarget& target) {
    if (!videoCanvas_ || !videoScale_ || !videoEnc_) return;
    const int effectiveFps = std::clamp(std::min(captureFps_, target.targetFps), 1, 60);
    const int bitrateKbps = std::clamp(target.maxBitrateBps / 1000, 300, 30000);
    if (effectiveFps != lastAppliedFps_) {
      g_object_set(videoCanvas_, "max-rate", effectiveFps, nullptr);
      g_object_set(videoEnc_, "key-int-max", static_cast<guint>(effectiveFps * 2), nullptr);
      lastAppliedFps_ = effectiveFps;
    }
    if (bitrateKbps != lastAppliedBitrateKbps_) {
      g_object_set(videoEnc_, "bitrate", static_cast<guint>(bitrateKbps), nullptr);
      lastAppliedBitrateKbps_ = bitrateKbps;
    }
    if (canvasWidth_ > 0 && canvasHeight_ > 0) {
      const int hostLongest = std::max(canvasWidth_, canvasHeight_);
      int scaledW = 0, scaledH = 0;
      if (target.maximumDimension > 0 && target.maximumDimension < hostLongest) {
        const double scale = static_cast<double>(target.maximumDimension) / static_cast<double>(hostLongest);
        scaledW = nexting::video_adaptive::AlignEven(static_cast<int>(std::lround(canvasWidth_ * scale)));
        scaledH = nexting::video_adaptive::AlignEven(static_cast<int>(std::lround(canvasHeight_ * scale)));
      }
      if (scaledW != lastAppliedScaledW_ || scaledH != lastAppliedScaledH_) {
        GstCaps* caps = scaledW > 0 && scaledH > 0
            ? gst_caps_new_simple("video/x-raw", "width", G_TYPE_INT, scaledW, "height", G_TYPE_INT, scaledH, nullptr)
            : gst_caps_new_empty_simple("video/x-raw");
        g_object_set(videoScale_, "caps", caps, nullptr);
        gst_caps_unref(caps);
        lastAppliedScaledW_ = scaledW;
        lastAppliedScaledH_ = scaledH;
      }
    }
  }

  static GstPadProbeReturn onVideoCaps(GstPad*, GstPadProbeInfo* info, gpointer data) {
    auto* event = GST_PAD_PROBE_INFO_EVENT(info);
    if (GST_EVENT_TYPE(event) != GST_EVENT_CAPS) return GST_PAD_PROBE_OK;
    GstCaps* caps = nullptr;
    gst_event_parse_caps(event, &caps);
    if (!caps || gst_caps_is_empty(caps)) return GST_PAD_PROBE_OK;
    int width = 0, height = 0;
    const auto* structure = gst_caps_get_structure(caps, 0);
    if (!gst_structure_get_int(structure, "width", &width) || !gst_structure_get_int(structure, "height", &height)) {
      return GST_PAD_PROBE_OK;
    }
    static_cast<Peer*>(data)->post([width, height](Peer& peer) {
      require(width > 0 && width <= 16384 && height > 0 && height <= 16384, "native_video_geometry_invalid");
      if (peer.canvasWidth_ > 0 && (peer.canvasWidth_ != width || peer.canvasHeight_ != height)) {
        // Portal logical extents belong to the approved stream. A topology
        // change requires fresh geometry and user consent.
        peer.fail("portal_stream_geometry_changed");
        return;
      }
      peer.canvasWidth_ = width;
      peer.canvasHeight_ = height;
      peer.displays_[0]["pixelWidth"] = width;
      peer.displays_[0]["pixelHeight"] = height;
      if (peer.inputDevice_) peer.inputDevice_->updateCanvas(width, height);
      const int hostEdge = std::max(width, height);
      (void)peer.videoAdaptive_.UpdatePreferences(std::nullopt, std::nullopt, false, hostEdge);
      peer.applyVideoTarget(peer.videoAdaptive_.CurrentTarget());
      peer.sendDisplayCatalog();
    });
    return GST_PAD_PROBE_OK;
  }

  static GstPadProbeReturn onFirstPacket(GstPad*, GstPadProbeInfo*, gpointer data) {
    static_cast<Peer*>(data)->post([](Peer& peer) {
      peer.hasVideoPacket_ = true;
      peer.refreshInput(true);
    });
    return GST_PAD_PROBE_REMOVE;
  }

  Json captureReceipt(const PortalStream& stream) {
    require(stream.width > 0 && stream.height > 0, "portal_stream_geometry_unavailable");
    const Json geometry{{"x", 0}, {"y", 0}, {"width", stream.width}, {"height", stream.height}};
    const Json display{{"id", kDisplayId}, {"physical", geometry}, {"encodedWidth", stream.width}, {"encodedHeight", stream.height}};
    displays_ = Json::array({{{"id", kDisplayId}, {"frameX", 0}, {"frameY", 0},
                              {"frameWidth", stream.width}, {"frameHeight", stream.height},
                              {"pixelWidth", stream.width}, {"pixelHeight", stream.height}, {"isMain", true}}});
    return {{"display", display}, {"desktop", geometry}, {"displays", displays_}, {"inputEpoch", 0}, {"inputSupported", false}};
  }

  GstWebRTCDataChannel* createChannel(const char* label, bool ordered) {
    auto* options = gst_structure_new("application/data-channel", "ordered", G_TYPE_BOOLEAN, ordered, nullptr);
    if (!ordered) gst_structure_set(options, "max-retransmits", G_TYPE_INT, 0, nullptr);
    GstWebRTCDataChannel* result = nullptr;
    g_signal_emit_by_name(rtc_, "create-data-channel", label, options, &result);
    gst_structure_free(options);
    require(result != nullptr, "native_data_channel_unavailable");
    return result;
  }

  static void onState(GObject* source, GParamSpec*, gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    GstWebRTCPeerConnectionState state = GST_WEBRTC_PEER_CONNECTION_STATE_NEW;
    g_object_get(source, "connection-state", &state, nullptr);
    self.post([state](Peer& peer) {
      peer.connected_ = state == GST_WEBRTC_PEER_CONNECTION_STATE_CONNECTED;
      if (!peer.connected_) {
        peer.invalidateInput("peer_lost", true);
        if (peer.micEnabled_) {
          peer.applyMicActions(peer.micPolicy_.onTransportLost());
          peer.restoreDefaultInputImmediately(/*includeManualPin=*/true);
          peer.emitMicState();
        }
      }
      switch (state) {
        case GST_WEBRTC_PEER_CONNECTION_STATE_NEW: peer.emit("peer.state", nullptr, {{"state", "new"}}); break;
        case GST_WEBRTC_PEER_CONNECTION_STATE_CONNECTING: peer.emit("peer.state", nullptr, {{"state", "connecting"}}); break;
        case GST_WEBRTC_PEER_CONNECTION_STATE_CONNECTED:
          if (peer.videoPad_) {
            gst_pad_send_event(peer.videoPad_, gst_video_event_new_upstream_force_key_unit(GST_CLOCK_TIME_NONE, true, 0));
          }
          peer.emit("peer.state", nullptr, {{"state", "connected"}});
          break;
        case GST_WEBRTC_PEER_CONNECTION_STATE_DISCONNECTED: peer.emit("peer.state", nullptr, {{"state", "disconnected"}}); break;
        case GST_WEBRTC_PEER_CONNECTION_STATE_FAILED: peer.emit("peer.state", nullptr, {{"state", "failed"}}); break;
        case GST_WEBRTC_PEER_CONNECTION_STATE_CLOSED: peer.emit("peer.state", nullptr, {{"state", "closed"}}); break;
      }
      if (peer.connected_) {
        if (peer.audioPendingStop_) peer.finishAudioStop();
        peer.refreshInput(true);
        if (peer.micEnabled_ && peer.micChannelOpen_) {
          peer.refreshMicEnvironment(true);
        }
      }
      if (peer.terminal_) peer.refreshTerminal();
    });
  }

  static void onIce(GstElement*, guint index, const gchar* candidate, gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    if (!candidate || !*candidate) return;
    self.post([index, value = std::string(candidate)](Peer& peer) {
      require(index < peer.localMids_.size(), "invalid_candidate");
      peer.emit("peer.candidate", nullptr, {{"sdpMLineIndex", index}, {"sdpMid", peer.localMids_[index]}, {"candidate", value}});
    });
  }

  static bool promiseSucceeded(GstPromise* promise) {
    if (gst_promise_wait(promise) != GST_PROMISE_RESULT_REPLIED) return false;
    const auto* reply = gst_promise_get_reply(promise);
    return !reply || !gst_structure_has_field(reply, "error");
  }

  static bool padHasCaps(GstPad* pad) {
    if (!pad) return false;
    auto* caps = gst_pad_get_current_caps(pad);
    const bool ready = caps != nullptr;
    if (caps) gst_caps_unref(caps);
    return ready;
  }

  void beginOffer(const Json& row, const Json& request) {
    require(offerRequest_.is_null(), "operation_in_progress");
    require(!row.value("iceRestart", false), "ice_restart_unsupported");
    require(hosting_ && localMids_.empty(), "invalid_state");
    const bool waitVideo = videoPad_ && !padHasCaps(videoPad_);
    const bool waitAudio = audioPad_ && !audioDegraded_.load(std::memory_order_acquire) && !padHasCaps(audioPad_);
    if (waitVideo || waitAudio) {
      offerRequest_ = request;
      const auto now = g_get_monotonic_time();
      offerDeadline_ = now + 8 * G_TIME_SPAN_SECOND;
      audioOfferDeadline_ = now + 2 * G_TIME_SPAN_SECOND;
      offerWatch_ = g_timeout_add(20, onOfferReady, this);
      return;
    }
    makeDescription(request, true);
  }

  static gboolean onOfferReady(gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    const bool hasVideo = !self.videoPad_ || padHasCaps(self.videoPad_);
    const bool audioActive = self.audioPad_ && !self.audioDegraded_.load(std::memory_order_acquire);
    const bool hasAudio = !audioActive || padHasCaps(self.audioPad_);
    const auto now = g_get_monotonic_time();
    if (!self.finishing_) {
      if (!hasVideo && now < self.offerDeadline_) return G_SOURCE_CONTINUE;
      if (hasVideo && !hasAudio && now < self.audioOfferDeadline_) return G_SOURCE_CONTINUE;
      if (hasVideo && !hasAudio && audioActive) self.degradeAudio("audio_capture_timeout");
    }
    self.offerWatch_ = 0;
    if (!self.finishing_) {
      auto request = std::exchange(self.offerRequest_, Json());
      try {
        require(hasVideo, "native_video_no_frames");
        self.makeDescription(request, true);
      } catch (const ProtocolError& error) {
        self.fail(error.what(), request);
      }
    }
    return G_SOURCE_REMOVE;
  }

  void makeDescription(const Json& request, bool offer) {
    require(localMids_.empty() && (offer || !remoteMids_.empty()), "invalid_state");
    const char* type = offer ? "offer" : "answer";
    auto* promise = gst_promise_new();
    g_signal_emit_by_name(rtc_, offer ? "create-offer" : "create-answer", nullptr, promise);
    GstWebRTCSessionDescription* raw = nullptr;
    if (promiseSucceeded(promise)) {
      if (const auto* reply = gst_promise_get_reply(promise)) {
        gst_structure_get(reply, type, GST_TYPE_WEBRTC_SESSION_DESCRIPTION, &raw, nullptr);
      }
    }
    gst_promise_unref(promise);
    Description description(raw, gst_webrtc_session_description_free);
    require(description != nullptr, "description_failed");
    if (terminal_) validateDataOnly(description->sdp, "terminal_media_forbidden");
    localMids_ = mids(description->sdp);
    require(!localMids_.empty(), "description_failed");
    std::unique_ptr<char, decltype(&g_free)> sdp(gst_sdp_message_as_text(description->sdp), g_free);
    require(sdp && std::char_traits<char>::length(sdp.get()) <= kSdpLimit, "description_failed");
    applyDescription("set-local-description", description.get());
    emit("peer.description", request, {{"descriptionType", type}, {"sdp", sdp.get()}});
  }

  static std::vector<std::string> mids(const GstSDPMessage* sdp) {
    std::vector<std::string> result;
    const auto length = gst_sdp_message_medias_len(sdp);
    require(length <= 8, "description_failed");
    for (guint i = 0; i < length; ++i) {
      const auto* media = gst_sdp_message_get_media(sdp, i);
      const auto* mid = gst_sdp_media_get_attribute_val(media, "mid");
      require(mid && *mid && std::char_traits<char>::length(mid) <= 256, "description_failed");
      result.emplace_back(mid);
    }
    return result;
  }

  void applyDescription(const char* action, GstWebRTCSessionDescription* description) {
    auto* promise = gst_promise_new();
    g_signal_emit_by_name(rtc_, action, description, promise);
    const bool applied = promiseSucceeded(promise);
    gst_promise_unref(promise);
    require(applied, "description_failed");
  }

  static void validateDataOnly(const GstSDPMessage* sdp, const char* error) {
    require(gst_sdp_message_medias_len(sdp) == 1, error);
    const auto* media = gst_sdp_message_get_media(sdp, 0);
    require(media && gst_sdp_media_get_media(media) &&
            std::string_view(gst_sdp_media_get_media(media)) == "application", error);
  }

  static void validateMicOnly(const GstSDPMessage* sdp, const char* error) {
    const auto len = gst_sdp_message_medias_len(sdp);
    require(len >= 1 && len <= 4, error);
    for (guint i = 0; i < len; ++i) {
      const auto* media = gst_sdp_message_get_media(sdp, i);
      require(media && gst_sdp_media_get_media(media), error);
      const std::string_view kind(gst_sdp_media_get_media(media));
      require(kind == "audio" || kind == "application", error);
    }
  }

  void setDescription(const Json& row, const Json& request) {
    const char* type = hosting_ ? "answer" : "offer";
    require((!hosting_ || !localMids_.empty()) && remoteMids_.empty() &&
            readText(row, "descriptionType", 6) == type, "invalid_state");
    const auto sdp = readText(row, "sdp", kSdpLimit);
    GstSDPMessage* parsed = nullptr;
    require(gst_sdp_message_new(&parsed) == GST_SDP_OK, "description_failed");
    Description description(gst_webrtc_session_description_new(
        hosting_ ? GST_WEBRTC_SDP_TYPE_ANSWER : GST_WEBRTC_SDP_TYPE_OFFER, parsed),
        gst_webrtc_session_description_free);
    require(gst_sdp_message_parse_buffer(reinterpret_cast<const guint8*>(sdp.data()), sdp.size(), parsed) == GST_SDP_OK,
            "description_failed");
    const auto remoteMids = mids(parsed);
    if (hosting_) require(remoteMids == localMids_, "description_failed");
    if (fileOnly_ || terminal_) validateDataOnly(parsed, terminal_ ? "terminal_media_forbidden" : "file_media_forbidden");
    if (micOnly_) validateMicOnly(parsed, "mic_only_video_forbidden");
    applyDescription("set-remote-description", description.get());
    remoteMids_ = remoteMids;
    for (const auto& candidate : candidates_) submitCandidate(candidate);
    candidates_.clear();
    emit("peer.descriptionApplied", request, {{"descriptionType", type}});
  }

  void addCandidate(const Json& row, const Json& request) {
    Candidate candidate{static_cast<guint>(readInteger(row, "sdpMLineIndex", 0, 65535)),
                        readText(row, "sdpMid", 256, true), readText(row, "candidate", 16384)};
    require(candidate.sdp.rfind("candidate:", 0) == 0 && candidate.sdp.find_first_of("\r\n") == std::string::npos,
            "invalid_candidate");
    if (remoteMids_.empty()) {
      require(candidates_.size() < 128, "candidate_queue_full");
      candidates_.push_back(std::move(candidate));
      emit("peer.candidateQueued", request);
    } else {
      submitCandidate(candidate);
      emit("peer.candidateSubmitted", request);
    }
  }

  void submitCandidate(const Candidate& candidate) {
    require(candidate.index < remoteMids_.size() &&
            (candidate.mid.empty() || candidate.mid == remoteMids_[candidate.index]), "invalid_candidate");
    g_signal_emit_by_name(rtc_, "add-ice-candidate", candidate.index, candidate.sdp.c_str());
  }

  void sendControl(Json packet) {
    if (!controlOpen_) return;
    packet["protocolVersion"] = {{"major", 1}, {"minor", 0}};
    const auto serialized = packet.dump();
    gst_webrtc_data_channel_send_string_full(control_, serialized.c_str(), nullptr);
  }

  void sendDisplayCatalog() {
    if (canvasWidth_ <= 0) return;
    sendControl({{"type", "displayList"}, {"displays", displays_}, {"activeId", kDisplayId}});
  }

  void invalidateInput(const char* reason, bool announce) {
    if (!inputReady_) return;
    inputReady_ = false;
    if (inputDevice_) {
      portal_->clearQueuedInput();
      inputDevice_->release();
    }
    if (announce) {
      sendControl({{"type", "controlUnavailable"}, {"inputEpoch", inputEpoch_}, {"reason", reason}});
      emit("peer.inputConfigured", nullptr, {{"inputEpoch", inputEpoch_}, {"ready", false}});
    }
  }

  void refreshInput(bool announce) {
    if (inputReady_ || inputConsumed_ || !inputDevice_ || !portal_->availableForInput() || !portal_->inputIdle() ||
        !connected_ || !hasVideoPacket_ || !controlOpen_ || !motionOpen_ || canvasWidth_ <= 0) return;
    inputReady_ = true;
    inputConsumed_ = true;
    sendControl({{"type", "controlReady"}, {"inputEpoch", inputEpoch_}});
    if (announce) emit("peer.inputConfigured", nullptr, {{"inputEpoch", inputEpoch_}, {"ready", true}});
  }

  void sendFeedbackRequest() {
    if (!controlOpen_ || !control_ || fileOnly_ || terminal_) return;
    const auto frame = nexting::video_adaptive::EncodeFeedbackRequest(true);
    Bytes bytes(g_bytes_new(frame.data(), frame.size()), g_bytes_unref);
    gst_webrtc_data_channel_send_data_full(control_, bytes.get(), nullptr);
  }

  void drainReceiverFeedback() {
    if (!pendingFeedback_) return;
    const auto incoming = *pendingFeedback_;
    pendingFeedback_.reset();
    if (incoming.sequence <= lastFeedbackSequence_) return;
    lastFeedbackSequence_ = incoming.sequence;
    lastFeedbackMs_ = g_get_monotonic_time() / 1000;
    if (incoming.playoutPressure == nexting::video_adaptive::Pressure::Limited) playoutLimited_ = true;
    else if (incoming.playoutPressure == nexting::video_adaptive::Pressure::Normal) playoutLimited_ = false;
    if (incoming.decodePressure == nexting::video_adaptive::Pressure::Limited) decodeLimited_ = true;
    else if (incoming.decodePressure == nexting::video_adaptive::Pressure::Normal) decodeLimited_ = false;
    remoteThermalLimited_ = incoming.thermalLimited;
    if (incoming.qualityPreset.has_value() || incoming.viewportLongestEdge.has_value()) {
      const int hostEdge = std::max(canvasWidth_, canvasHeight_);
      const auto updated = videoAdaptive_.UpdatePreferences(
          incoming.qualityPreset,
          incoming.viewportLongestEdge,
          incoming.viewportLongestEdge.has_value(),
          hostEdge > 0 ? std::optional<int>(hostEdge) : std::nullopt);
      if (updated.changed) applyVideoTarget(updated);
    }
  }

  static RtcStats parseStatsReply(const GstStructure* reply) {
    struct Collector {
      RtcStats stats;
      std::map<std::string, std::string> codecs;
      std::string videoCodecId;
      std::string videoTransportId;
      std::map<std::string, std::string> transportSelectedPair;
      std::map<std::string, std::string> candidateTypes;
      struct Pair {
        std::string localId;
        std::string remoteId;
        std::optional<int> availableOutgoingBitrateBps;
      };
      std::map<std::string, Pair> pairs;
    } collector;
    if (!reply) return collector.stats;
    gst_structure_foreach(reply, [](GQuark, const GValue* value, gpointer userData) -> gboolean {
      if (!GST_VALUE_HOLDS_STRUCTURE(value)) return TRUE;
      const auto* s = gst_value_get_structure(value);
      gint typeInt = 0;
      if (!gst_structure_get_enum(s, "type", GST_TYPE_WEBRTC_STATS_TYPE, &typeInt)) return TRUE;
      const auto type = static_cast<GstWebRTCStatsType>(typeInt);
      const auto* idRaw = gst_structure_get_string(s, "id");
      const std::string id = idRaw ? idRaw : "";
      auto& c = *static_cast<Collector*>(userData);
      if (type == GST_WEBRTC_STATS_CODEC) {
        if (const auto* mime = gst_structure_get_string(s, "mime-type"); mime && !id.empty()) {
          c.codecs[id] = mime;
        }
      } else if (type == GST_WEBRTC_STATS_LOCAL_CANDIDATE || type == GST_WEBRTC_STATS_REMOTE_CANDIDATE) {
        if (const auto* candType = gst_structure_get_string(s, "candidate-type"); candType && !id.empty()) {
          c.candidateTypes[id] = candType;
        }
      } else if (type == GST_WEBRTC_STATS_TRANSPORT) {
        if (const auto* selected = gst_structure_get_string(s, "selected-candidate-pair-id"); selected && !id.empty()) {
          c.transportSelectedPair[id] = selected;
        }
      } else if (type == GST_WEBRTC_STATS_CANDIDATE_PAIR) {
        Collector::Pair pair;
        if (const auto* localId = gst_structure_get_string(s, "local-candidate-id")) pair.localId = localId;
        if (const auto* remoteId = gst_structure_get_string(s, "remote-candidate-id")) pair.remoteId = remoteId;
        gdouble bps = 0.0;
        if (gst_structure_get_double(s, "available-outgoing-bitrate", &bps) &&
            std::isfinite(bps) && bps > 0.0 && bps < 1e9) {
          pair.availableOutgoingBitrateBps = static_cast<int>(bps);
        }
        if (!id.empty()) c.pairs[id] = std::move(pair);
      } else if (type == GST_WEBRTC_STATS_OUTBOUND_RTP) {
        const auto* kindRaw = gst_structure_get_string(s, "kind");
        const std::string_view kind = kindRaw ? kindRaw : "";
        guint64 packets = 0, bytes = 0;
        gst_structure_get_uint64(s, "packets-sent", &packets);
        gst_structure_get_uint64(s, "bytes-sent", &bytes);
        if (kind == "video") {
          c.stats.videoPacketsSent += packets;
          c.stats.videoBytesSent += bytes;
          if (const auto* transport = gst_structure_get_string(s, "transport-id")) c.videoTransportId = transport;
          if (const auto* codec = gst_structure_get_string(s, "codec-id")) c.videoCodecId = codec;
        } else if (kind == "audio") {
          c.stats.audioPacketsSent += packets;
          c.stats.audioBytesSent += bytes;
        }
      } else if (type == GST_WEBRTC_STATS_REMOTE_INBOUND_RTP) {
        const auto* kindRaw = gst_structure_get_string(s, "kind");
        if (kindRaw && std::string_view(kindRaw) == "video") {
          gdouble loss = 0.0;
          if (gst_structure_get_double(s, "fraction-lost", &loss) &&
              std::isfinite(loss) && loss >= 0.0 && loss <= 1.0) {
            c.stats.videoFractionLost = loss;
          }
        }
      }
      return TRUE;
    }, &collector);
    const Collector::Pair* activePair = nullptr;
    if (!collector.videoTransportId.empty()) {
      if (const auto tit = collector.transportSelectedPair.find(collector.videoTransportId);
          tit != collector.transportSelectedPair.end()) {
        if (const auto pit = collector.pairs.find(tit->second); pit != collector.pairs.end()) {
          activePair = &pit->second;
        }
      }
    }
    if (!activePair) {
      for (const auto& [tid, pid] : collector.transportSelectedPair) {
        (void)tid;
        if (const auto pit = collector.pairs.find(pid); pit != collector.pairs.end()) {
          activePair = &pit->second;
          break;
        }
      }
    }
    if (activePair) {
      collector.stats.availableOutgoingBitrateBps = activePair->availableOutgoingBitrateBps;
      const auto lit = collector.candidateTypes.find(activePair->localId);
      const auto rit = collector.candidateTypes.find(activePair->remoteId);
      if (lit != collector.candidateTypes.end() && rit != collector.candidateTypes.end()) {
        const bool isRelay = (lit->second == "relay" || rit->second == "relay");
        collector.stats.directPath = !isRelay;
        collector.stats.relayPath = isRelay;
      }
    }
    if (const auto cit = collector.codecs.find(collector.videoCodecId); cit != collector.codecs.end()) {
      collector.stats.videoCodec = cit->second;
    }
    return collector.stats;
  }

  static gboolean onStatsTick(gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    if (self.finishing_ || !self.rtc_) {
      self.statsWatch_ = 0;
      return G_SOURCE_REMOVE;
    }
    if (self.statsInFlight_) return G_SOURCE_CONTINUE;
    self.statsInFlight_ = true;
    auto* owner = new std::shared_ptr<AsyncOwner>(self.asyncOwner_);
    auto* promise = gst_promise_new_with_change_func(
        [](GstPromise* p, gpointer userData) {
          std::unique_ptr<std::shared_ptr<AsyncOwner>> holder(static_cast<std::shared_ptr<AsyncOwner>*>(userData));
          RtcStats parsed;
          if (gst_promise_wait(p) == GST_PROMISE_RESULT_REPLIED) {
            parsed = parseStatsReply(gst_promise_get_reply(p));
          }
          gst_promise_unref(p);
          std::lock_guard<std::mutex> lock((*holder)->mutex);
          if ((*holder)->peer) {
            (*holder)->peer->post([stats = std::move(parsed)](Peer& peer) { peer.onStats(stats); });
          }
        },
        owner, nullptr);
    g_signal_emit_by_name(self.rtc_, "get-stats", nullptr, promise);
    return G_SOURCE_CONTINUE;
  }

  void onStats(const RtcStats& stats) {
    statsInFlight_ = false;
    if (finishing_ || fileOnly_ || terminal_ || micOnly_) return;
    drainReceiverFeedback();
    const int64_t nowMs = g_get_monotonic_time() / 1000;
    const uint64_t encodedNow = encodedVideoFrames_.load(std::memory_order_relaxed);
    const int encodedDelta = encodedNow >= lastEncodedVideoFrames_
        ? static_cast<int>(std::min<uint64_t>(1000, encodedNow - lastEncodedVideoFrames_))
        : 0;
    lastEncodedVideoFrames_ = encodedNow;
    const uint64_t bytesDelta = stats.videoBytesSent >= lastVideoBytesSent_
        ? stats.videoBytesSent - lastVideoBytesSent_ : 0;
    const int64_t elapsedMs = lastStatsMs_ > 0 ? std::max<int64_t>(250, nowMs - lastStatsMs_) : 1000;
    lastVideoBytesSent_ = stats.videoBytesSent;
    lastStatsMs_ = nowMs;

    std::optional<int> effectiveAvailableBps = stats.availableOutgoingBitrateBps;
    const double loss = stats.videoFractionLost.value_or(0.0);
    if (!effectiveAvailableBps && connected_) {
      const int64_t observedBps = static_cast<int64_t>((bytesDelta * 8000ULL) / static_cast<uint64_t>(elapsedMs));
      if (loss <= 0.01 && encodedDelta > 0) {
        effectiveAvailableBps = static_cast<int>(std::min<int64_t>(
            100'000'000, std::max<int64_t>(observedBps, videoAdaptive_.CurrentTarget().maxBitrateBps)));
      } else if (observedBps > 0) {
        effectiveAvailableBps = static_cast<int>(std::min<int64_t>(100'000'000, observedBps));
      }
    }

    const bool freshFeedback = lastFeedbackMs_ > 0 && (nowMs - lastFeedbackMs_) <= 15000;
    const bool bwLimited = effectiveAvailableBps.has_value() && *effectiveAvailableBps < 500'000;
    nexting::video_adaptive::Sample sample;
    sample.availableBitrateBps = effectiveAvailableBps;
    sample.lossFraction = stats.videoFractionLost;
    sample.activeFrames = encodedDelta;
    sample.playoutLimited = freshFeedback && playoutLimited_;
    sample.decodeLimited = freshFeedback && decodeLimited_;
    sample.cpuLimited = false;
    sample.thermalLimited = freshFeedback && remoteThermalLimited_;
    sample.bandwidthStarved = bwLimited && encodedDelta == 0 && capturedVideoFrames_.load(std::memory_order_relaxed) > 0;
    sample.directPath = stats.directPath;
    sample.relayPath = stats.relayPath;
    sample.nowMs = nowMs;
    const auto target = videoAdaptive_.Consume(sample);
    if (target.changed) applyVideoTarget(target);
    if (audioRequested_) emitAudio(stats.audioPacketsSent, stats.audioBytesSent);
  }

  static void onInputOpen(GstWebRTCDataChannel* channel, gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    self.post([control = channel == self.control_](Peer& peer) {
      if (control) {
        peer.controlOpen_ = true;
        peer.sendDisplayCatalog();
        peer.sendFeedbackRequest();
      } else {
        peer.motionOpen_ = true;
      }
      peer.refreshInput(true);
    });
  }

  static void onInputClose(GstWebRTCDataChannel* channel, gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    self.post([control = channel == self.control_](Peer& peer) {
      (control ? peer.controlOpen_ : peer.motionOpen_) = false;
      peer.invalidateInput("channel_closed", true);
    });
  }

  static void onInputString(GstWebRTCDataChannel* channel, const gchar* frame, gpointer data) {
    if (!frame) return;
    const auto size = strnlen(frame, kInputLimit + 1);
    if (size <= kInputLimit) queueInput(channel, frame, size, data);
  }

  static void onInputData(GstWebRTCDataChannel* channel, GBytes* frame, gpointer data) {
    if (!frame) return;
    gsize size = 0;
    const auto* raw = static_cast<const char*>(g_bytes_get_data(frame, &size));
    if (size <= kInputLimit) queueInput(channel, raw, size, data);
  }

  static void queueInput(GstWebRTCDataChannel* channel, const char* frame, size_t size, gpointer data) {
    if (size == 0) return;
    auto& self = *static_cast<Peer*>(data);
    self.post([motion = channel == self.motion_, packet = std::string(frame, size)](Peer& peer) {
      if (nexting::video_adaptive::IsFeedbackFrame(packet)) {
        if (const auto parsed = nexting::video_adaptive::ParseFeedbackReport(packet)) {
          if (!peer.pendingFeedback_ || parsed->sequence > peer.pendingFeedback_->sequence) {
            peer.pendingFeedback_ = *parsed;
          }
          peer.drainReceiverFeedback();
        }
        return;
      }
      if (peer.inputReady_) peer.inputDevice_->apply(packet, motion, peer.inputEpoch_);
    }, size);
  }

  void stopClipboard() {
    if (clipboardWatch_) g_source_remove(std::exchange(clipboardWatch_, 0u));
    clipboard_.reset();
  }

  void emitClipboard() {
    const auto counters = clipboard_ ? clipboard_->counters() : nexting::clipboard::Counters{};
    const char* state = clipboard_ ? clipboard_->state() : "unavailable";
    Json event{{"state", state}, {"sent", counters.sent}, {"sentBytes", counters.sentBytes},
        {"received", counters.received}, {"receivedBytes", counters.receivedBytes},
        {"rejected", counters.rejected}, {"skipped", counters.skipped}, {"failed", counters.failed}};
    if (event != clipboardReceipt_) {
      clipboardReceipt_ = event;
      emit("peer.clipboard", nullptr, std::move(event));
    }
  }

  void tickClipboard() {
    if (!clipboard_ || !clipboardWatch_) return;
    clipboard_->tick();
    for (int i = 0; i < 6 && clipboard_->hasOutgoing(); ++i) {
      guint64 buffered = 0, control = 0;
      g_object_get(clipboardChannel_, "buffered-amount", &buffered, nullptr);
      g_object_get(control_, "buffered-amount", &control, nullptr);
      if (buffered >= kFileLow || control > 0) break;
      const auto frame = clipboard_->nextFrame();
      if (!frame || !gst_webrtc_data_channel_send_string_full(clipboardChannel_, frame->c_str(), nullptr)) break;
    }
    emitClipboard();
  }

  static void onClipboardOpen(GstWebRTCDataChannel*, gpointer data) {
    static_cast<Peer*>(data)->post([](Peer& peer) {
      if (!peer.clipboard_ || peer.clipboardWatch_) return;
      peer.clipboardWatch_ = g_timeout_add(50, [](gpointer data) -> gboolean {
        static_cast<Peer*>(data)->tickClipboard();
        return G_SOURCE_CONTINUE;
      }, &peer);
      peer.tickClipboard();
    });
  }

  static void onClipboardClose(GstWebRTCDataChannel*, gpointer data) {
    static_cast<Peer*>(data)->post([](Peer& peer) {
      peer.stopClipboard();
      peer.emitClipboard();
    });
  }

  static void onClipboardError(GstWebRTCDataChannel*, GError*, gpointer data) {
    onClipboardClose(nullptr, data);
  }

  static void onClipboardString(GstWebRTCDataChannel*, const gchar* frame, gpointer data) {
    if (!frame) return;
    queueClipboard(frame, strnlen(frame, nexting::clipboard::kMaxFrameBytes + 1), data);
  }

  static void onClipboardData(GstWebRTCDataChannel*, GBytes* frame, gpointer data) {
    if (!frame) return;
    gsize length = 0;
    const auto* raw = static_cast<const char*>(g_bytes_get_data(frame, &length));
    queueClipboard(raw, length, data);
  }

  static void queueClipboard(const char* raw, size_t length, gpointer data) {
    if (!length || length > nexting::clipboard::kMaxFrameBytes) return;
    static_cast<Peer*>(data)->post([packet = std::string(raw, length)](Peer& peer) {
      if (!peer.clipboard_) return;
      try {
        peer.clipboard_->receive(packet);
        peer.tickClipboard();
      } catch (const std::exception&) {
        peer.stopClipboard();
        peer.emitClipboard();
      }
    }, length, true);
  }

  TerminalLane& terminalLane(std::string_view label) {
    require(label == kTerminalControl || label == kTerminalOutput, "terminal_protocol");
    return label == kTerminalControl ? terminalControl_ : terminalOutput_;
  }

  static std::string channelLabel(GstWebRTCDataChannel* channel) {
    gchar* value = nullptr;
    g_object_get(channel, "label", &value, nullptr);
    std::unique_ptr<gchar, decltype(&g_free)> label(value, g_free);
    return label ? label.get() : "";
  }

  void refreshTerminal() {
    const bool ready = terminalControl_.open && terminalOutput_.open && connected_;
    if (terminalReady_ && !ready) {
      fail("terminal_disconnected");
      return;
    }
    if (ready && !terminalReady_) {
      terminalReady_ = true;
      emit("peer.terminalChannels", nullptr, {{"ready", true}});
    }
  }

  void listenTerminal(GstWebRTCDataChannel* channel) {
    g_object_set(channel, "buffered-amount-low-threshold", kFileLow, nullptr);
    g_signal_connect(channel, "on-open", G_CALLBACK(onTerminalOpen), this);
    g_signal_connect(channel, "on-close", G_CALLBACK(onTerminalClose), this);
    g_signal_connect(channel, "on-error", G_CALLBACK(onTerminalError), this);
    g_signal_connect(channel, "on-buffered-amount-low", G_CALLBACK(onTerminalDrain), this);
    g_signal_connect(channel, "on-message-data", G_CALLBACK(onTerminalMessage), this);
    g_signal_connect(channel, "on-message-string", G_CALLBACK(onTerminalString), this);
  }

  static void onPrepareTerminal(GstElement*, GstWebRTCDataChannel* channel, gboolean local, gpointer data) {
    if (!local) static_cast<Peer*>(data)->listenTerminal(channel);
  }

  static void onAdoptTerminal(GstElement*, GstWebRTCDataChannel* channel, gpointer data) {
    auto holder = std::shared_ptr<GstWebRTCDataChannel>(
        GST_WEBRTC_DATA_CHANNEL(g_object_ref(channel)), g_object_unref);
    static_cast<Peer*>(data)->post([holder = std::move(holder)](Peer& peer) {
      auto& lane = peer.terminalLane(channelLabel(holder.get()));
      require(!lane.channel, "terminal_protocol");
      gboolean ordered = false, negotiated = true;
      gint maxRetransmits = 0, maxLifetime = 0;
      GstWebRTCDataChannelState state = GST_WEBRTC_DATA_CHANNEL_STATE_CONNECTING;
      g_object_get(holder.get(), "ordered", &ordered, "negotiated", &negotiated, "max-retransmits", &maxRetransmits,
                   "max-packet-lifetime", &maxLifetime, "ready-state", &state, nullptr);
      require(ordered && !negotiated && maxRetransmits == -1 && maxLifetime == -1, "terminal_protocol");
      lane.channel = GST_WEBRTC_DATA_CHANNEL(g_object_ref(holder.get()));
      lane.open = state == GST_WEBRTC_DATA_CHANNEL_STATE_OPEN;
      peer.refreshTerminal();
    });
  }

  static void onTerminalOpen(GstWebRTCDataChannel* channel, gpointer data) {
    auto holder = std::shared_ptr<GstWebRTCDataChannel>(
        GST_WEBRTC_DATA_CHANNEL(g_object_ref(channel)), g_object_unref);
    static_cast<Peer*>(data)->post([holder = std::move(holder)](Peer& peer) {
      auto& lane = peer.terminalLane(channelLabel(holder.get()));
      if (!lane.channel) return;  // Adoption will check the current channel state.
      require(lane.channel == holder.get(), "terminal_protocol");
      lane.open = true;
      peer.refreshTerminal();
    });
  }

  static void onTerminalClose(GstWebRTCDataChannel*, gpointer data) {
    static_cast<Peer*>(data)->post([](Peer& peer) { peer.fail("terminal_channel_closed"); });
  }

  static void onTerminalError(GstWebRTCDataChannel*, GError*, gpointer data) {
    onTerminalClose(nullptr, data);
  }

  static void onTerminalString(GstWebRTCDataChannel*, const gchar*, gpointer data) {
    static_cast<Peer*>(data)->post([](Peer& peer) { peer.fail("terminal_protocol"); });
  }

  static void onTerminalDrain(GstWebRTCDataChannel* channel, gpointer data) {
    static_cast<Peer*>(data)->post([label = channelLabel(channel)](Peer& peer) {
      peer.flushTerminal(peer.terminalLane(label));
    });
  }

  static void onTerminalMessage(GstWebRTCDataChannel* channel, GBytes* bytes, gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    if (!bytes || g_bytes_get_size(bytes) == 0 || g_bytes_get_size(bytes) > kTerminalFrame) {
      onTerminalString(nullptr, nullptr, data);
      return;
    }
    gsize size = 0;
    const auto* raw = static_cast<const char*>(g_bytes_get_data(bytes, &size));
    auto packet = std::make_shared<TerminalBytes>(std::string_view(raw, size));
    self.post([label = channelLabel(channel), packet = std::move(packet)](Peer& peer) {
      require(peer.terminalReady_, "terminal_protocol");
      peer.terminal_->fromPeer(label, packet->bytes);
    }, size);
  }

  void sendTerminal(std::string_view label, std::string_view packet) {
    require(terminalReady_, "terminal_channel_closed");
    auto& lane = terminalLane(label);
    const size_t byteLimit = label == kTerminalControl ? 65536 : nexting::terminal::kTerminalWireBytes;
    require(nexting::terminal::QueueFits(lane.bytes, lane.pending.size(), packet.size(),
                                        byteLimit, nexting::terminal::kTerminalFrames), "terminal_backpressure");
    lane.pending.push_back(std::make_shared<TerminalBytes>(packet));
    lane.bytes += packet.size();
    flushTerminal(lane);
  }

  void flushTerminal(TerminalLane& lane) {
    if (!lane.open) return;
    guint64 buffered = 0;
    g_object_get(lane.channel, "buffered-amount", &buffered, nullptr);
    while (!lane.pending.empty()) {
      const auto& packet = lane.pending.front();
      if (buffered + packet->bytes.size() > kTerminalHigh) break;
      // Retain the sensitive-bytes owner through GStreamer's asynchronous send.
      auto* owner = new std::shared_ptr<TerminalBytes>(packet);
      Bytes bytes(g_bytes_new_with_free_func(packet->bytes.data(), packet->bytes.size(),
          [](gpointer data) { delete static_cast<std::shared_ptr<TerminalBytes>*>(data); }, owner),
          g_bytes_unref);
      require(gst_webrtc_data_channel_send_data_full(lane.channel, bytes.get(), nullptr), "terminal_backpressure");
      lane.bytes -= packet->bytes.size();
      lane.pending.pop_front();
      g_object_get(lane.channel, "buffered-amount", &buffered, nullptr);
    }
  }

  static void onFileOpen(GstWebRTCDataChannel*, gpointer data) {
    static_cast<Peer*>(data)->post([](Peer& peer) {
      peer.fileOpen_ = true;
      peer.emit("peer.fileChannel", nullptr, {{"state", "open"}});
    });
  }

  static void onFileClose(GstWebRTCDataChannel*, gpointer data) {
    static_cast<Peer*>(data)->post([](Peer& peer) { peer.closeFile(); });
  }

  static void onFileError(GstWebRTCDataChannel*, GError*, gpointer data) {
    onFileClose(nullptr, data);
  }

  static void onFileDrain(GstWebRTCDataChannel*, gpointer data) {
    static_cast<Peer*>(data)->post([](Peer& peer) { peer.flushFiles(); });
  }

  static void onFileMessage(GstWebRTCDataChannel*, GBytes* frame, gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    if (!frame || g_bytes_get_size(frame) == 0 || g_bytes_get_size(frame) > kMaxFrame) {
      onFileClose(nullptr, data);
      return;
    }
    self.post([frame = Bytes(g_bytes_ref(frame), g_bytes_unref)](Peer& peer) {
      if (!peer.fileOpen_) return;
      gsize size = 0;
      const auto* raw = static_cast<const guchar*>(g_bytes_get_data(frame.get(), &size));
      std::unique_ptr<char, decltype(&g_free)> base64(g_base64_encode(raw, size), g_free);
      peer.emit("peer.fileFrame", nullptr, {{"base64", base64.get()}});
    }, g_bytes_get_size(frame));
  }

  void sendFile(const std::string& encoded) {
    if (!fileOpen_) return;
    Bytes frame;
    try {
      frame = decodeFrame(encoded);
    } catch (const ProtocolError&) {
      closeFile();
      return;
    }
    if (fileQueue_.size() >= kQueueLimit || fileBytes_ + g_bytes_get_size(frame.get()) > kBufferLimit) {
      closeFile();
      return;
    }
    fileBytes_ += g_bytes_get_size(frame.get());
    fileQueue_.push_back(std::move(frame));
    flushFiles();
  }

  void flushFiles() {
    if (!fileOpen_) return;
    guint64 buffered = 0;
    g_object_get(file_, "buffered-amount", &buffered, nullptr);
    while (!fileQueue_.empty() && buffered < kFileHigh) {
      const auto& frame = fileQueue_.front();
      if (!gst_webrtc_data_channel_send_data_full(file_, frame.get(), nullptr)) {
        closeFile();
        return;
      }
      fileBytes_ -= g_bytes_get_size(frame.get());
      fileQueue_.pop_front();
      g_object_get(file_, "buffered-amount", &buffered, nullptr);
    }
    const bool pause = !fileQueue_.empty() || (filePaused_ ? buffered > kFileLow : buffered >= kFileHigh);
    if (pause != filePaused_) {
      filePaused_ = pause;
      emit("peer.fileFlow", nullptr, {{"paused", pause}, {"queuedBytes", fileBytes_}, {"bufferedAmount", buffered}});
    }
  }

  void closeFile() {
    if (!fileOpen_) return;
    fileOpen_ = false;
    fileQueue_.clear();
    fileBytes_ = 0;
    gst_webrtc_data_channel_close(file_);
    emit("peer.fileChannel", nullptr, {{"state", "closed"}});
  }

  // ── Remote Virtual Microphone (mic.input.v1 / session.micOnly.v1) ──────────

  static double monotonicSeconds() {
    return static_cast<double>(g_get_monotonic_time()) / 1'000'000.0;
  }

  void setupMicTransceiverAndPipeline(bool gstreamerMicAvailable, bool autoSwitchDefaultInput) {
    LinuxDefaultInputManager::recoverStaleBackupOnStartup();
    defaultInputManager_ =
        std::make_unique<LinuxDefaultInputManager>(identity_.session, autoSwitchDefaultInput);
    screenLockMonitor_ = std::make_unique<LinuxScreenLockMonitor>([this](bool locked) {
      post([locked](Peer& peer) { peer.onScreenLockChanged(locked); });
    });

    auto drvState = nexting::remote_mic::DriverState::Unavailable;
    if (gstreamerMicAvailable) {
      auto owner = asyncOwner_;
      const bool started = virtualMic_.start([owner]() {
        std::lock_guard<std::mutex> lock(owner->mutex);
        if (owner->peer) {
          owner->peer->post([](Peer& peer) { peer.degradeMic(); });
        }
      });
      if (started) drvState = nexting::remote_mic::DriverState::Ready;
    }

    micPolicy_ = nexting::remote_mic::RemoteMicGatePolicy(
        drvState,
        screenLockMonitor_ && screenLockMonitor_->isLocked(),
        /*consumersActive=*/false,
        /*supportsHotkey=*/false);

    // Pre-negotiate an independent recvonly Opus audio transceiver for controller -> host uplink.
    // RFC 7587 requires encoding-params=(string)2 (a=rtpmap:112 opus/48000/2) for Chromium/libwebrtc interop.
    auto* opusCaps = gst_caps_from_string(
        "application/x-rtp,media=audio,encoding-name=OPUS,clock-rate=48000,encoding-params=(string)2,payload=112");
    if (opusCaps) {
      GstWebRTCRTPTransceiver* tx = nullptr;
      g_signal_emit_by_name(rtc_, "add-transceiver",
                            GST_WEBRTC_RTP_TRANSCEIVER_DIRECTION_RECVONLY, opusCaps, &tx);
      gst_caps_unref(opusCaps);
      if (tx) micTransceiver_ = tx;
    }
    g_signal_connect(rtc_, "pad-added", G_CALLBACK(onIncomingPad), this);
  }

  void attachMicChannel() {
    micChannel_ = createChannel(nexting::remote_mic::kChannelLabel, true);
    g_signal_connect(micChannel_, "on-open", G_CALLBACK(onMicOpen), this);
    g_signal_connect(micChannel_, "on-close", G_CALLBACK(onMicClose), this);
    g_signal_connect(micChannel_, "on-error", G_CALLBACK(onMicError), this);
    g_signal_connect(micChannel_, "on-message-data", G_CALLBACK(onMicData), this);
    g_signal_connect(micChannel_, "on-message-string", G_CALLBACK(onMicString), this);
  }

  void cancelTailRestoreTimer() {
    if (micRestoreWatch_) {
      g_source_remove(std::exchange(micRestoreWatch_, 0u));
    }
  }

  void armTailRestoreTimer() {
    cancelTailRestoreTimer();
    if (!micEnabled_ || finishing_ || !defaultInputManager_) return;
    if (!defaultInputManager_->shouldArmTailRestore()) return;
    micRestoreWatch_ = g_timeout_add(
        nexting::remote_mic::RemoteMicDefaultInputPolicy::kTailRestoreGraceMs,
        onMicTailRestoreTimer, this);
  }

  void restoreDefaultInputImmediately(bool includeManualPin) {
    cancelTailRestoreTimer();
    if (!defaultInputManager_) return;
    if (defaultInputManager_->restoreIfOwned(includeManualPin)) {
      if (!finishing_ && micEnabled_) {
        refreshMicEnvironment(true);
      }
    }
  }

  static gboolean onMicTailRestoreTimer(gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    self.micRestoreWatch_ = 0;
    if (self.finishing_ || !self.micEnabled_ || !self.defaultInputManager_) {
      return G_SOURCE_REMOVE;
    }
    if (self.micPolicy_.phase() != nexting::remote_mic::RemoteMicGatePolicy::PhaseKind::Muted) {
      return G_SOURCE_REMOVE;
    }
    if (self.defaultInputManager_->restoreIfOwned(/*includeManualPin=*/false)) {
      self.refreshMicEnvironment(true);
    } else {
      self.emitMicState();
    }
    return G_SOURCE_REMOVE;
  }

  void stopMic() {
    if (micWatch_) g_source_remove(std::exchange(micWatch_, 0u));
    if (micPollWatch_) g_source_remove(std::exchange(micPollWatch_, 0u));
    cancelTailRestoreTimer();
    micChannelOpen_ = false;
    if (rtc_) {
      g_signal_handlers_disconnect_by_func(
          rtc_, reinterpret_cast<gpointer>(onIncomingPad), this);
    }
    GstElement* sinkToDisconnect = nullptr;
    {
      std::lock_guard<std::mutex> lock(micRxMutex_);
      micRxClosed_.store(true, std::memory_order_release);
      if (micSink_) {
        sinkToDisconnect = GST_ELEMENT(gst_object_ref(micSink_));
      }
    }
    if (sinkToDisconnect) {
      g_signal_handlers_disconnect_by_data(sinkToDisconnect, this);
      gst_object_unref(sinkToDisconnect);
    }
    virtualMic_.setGateOpen(false);
    virtualMic_.flushSilence();
    if (defaultInputManager_) {
      defaultInputManager_->restoreIfOwned(/*includeManualPin=*/true);
      defaultInputManager_.reset();
    }
    virtualMic_.stop();
    screenLockMonitor_.reset();
  }

  void degradeMic() {
    virtualMic_.setGateOpen(false);
    virtualMic_.flushSilence();
    applyMicActions(micPolicy_.onDriverIOError());
    restoreDefaultInputImmediately(/*includeManualPin=*/true);
    emitMicState();
  }

  void sendMicBytes(const std::optional<std::vector<uint8_t>>& frame) {
    if (!micChannelOpen_ || !micChannel_ || !frame.has_value() || frame->empty()) return;
    Bytes bytes(g_bytes_new(frame->data(), frame->size()), g_bytes_unref);
    (void)gst_webrtc_data_channel_send_data_full(micChannel_, bytes.get(), nullptr);
  }

  void applyMicActions(const std::vector<nexting::remote_mic::RemoteMicGatePolicy::Action>& actions) {
    using Kind = nexting::remote_mic::RemoteMicGatePolicy::Action::Kind;
    for (const auto& action : actions) {
      switch (action.kind) {
        case Kind::OpenAudioGate:
          virtualMic_.setGateOpen(true);
          break;
        case Kind::CloseAudioGate:
          virtualMic_.setGateOpen(false);
          break;
        case Kind::FlushSilence:
          virtualMic_.flushSilence();
          break;
        case Kind::EmitStatus:
          if (action.status.has_value()) {
            sendMicBytes(nexting::remote_mic::EncodeStatus(*action.status));
          }
          break;
        case Kind::PressHotkey:
        case Kind::ReleaseHotkey:
          // Wave 2 MVP omits mic.hotkey.v1 (supportsHotkey=false).
          break;
      }
    }
  }

  void refreshMicEnvironment(bool sendStatusOnChange) {
    if (!micEnabled_ || !defaultInputManager_) return;
    const auto drv = virtualMic_.isRunning()
                         ? nexting::remote_mic::DriverState::Ready
                         : nexting::remote_mic::DriverState::Unavailable;
    nexting::remote_mic::DefaultInputHints hints;
    const auto snap = defaultInputManager_->refresh(drv, hints);
    auto actions = micPolicy_.updateEnvironment(drv, snap.consumersActive, std::nullopt);
    bool droppedDriver = false;
    bool droppedHotkey = false;
    for (const auto& action : actions) {
      if (action.kind == nexting::remote_mic::RemoteMicGatePolicy::Action::Kind::EmitStatus &&
          action.status.has_value() && action.status->reason.has_value()) {
        const auto reason = *action.status->reason;
        if (reason == nexting::remote_mic::StopReason::DriverIOError ||
            reason == nexting::remote_mic::StopReason::DriverNotInstalled) {
          droppedDriver = true;
        } else if (reason == nexting::remote_mic::StopReason::InputUnavailable) {
          droppedHotkey = true;
        }
      }
    }
    if (sendStatusOnChange) {
      if (actions.empty()) {
        actions = micPolicy_.updateDefaultInputHints(hints);
      } else {
        micPolicy_.setDefaultInputHintsSilently(hints);
        // Re-emit latest status with updated hints.
        actions.back().status = micPolicy_.makeStatus(actions.back().status->reason);
      }
      applyMicActions(actions);
    } else {
      micPolicy_.setDefaultInputHintsSilently(hints);
    }
    if (droppedDriver || droppedHotkey) {
      cancelTailRestoreTimer();
      if (defaultInputManager_->restoreIfOwned(/*includeManualPin=*/droppedDriver)) {
        nexting::remote_mic::DefaultInputHints postRestoreHints;
        (void)defaultInputManager_->refresh(drv, postRestoreHints);
        if (sendStatusOnChange) {
          applyMicActions(micPolicy_.updateDefaultInputHints(postRestoreHints));
        } else {
          micPolicy_.setDefaultInputHintsSilently(postRestoreHints);
        }
      }
    }
    emitMicState();
  }

  void emitMicState() {
    if (!created_ || finishing_ || !micEnabled_) return;
    const char* notice = "none";
    const auto& hints = micPolicy_.defaultInputHints();
    if (defaultInputManager_ && defaultInputManager_->temporarySwitchActive() &&
        hints.has_value() && hints->defaultInputIsNextingMic) {
      notice = "temporarySwitched";
    } else if (micPolicy_.driverState() == nexting::remote_mic::DriverState::Ready &&
               hints.has_value() && !hints->defaultInputIsNextingMic &&
               !micPolicy_.consumersActive()) {
      notice = "notSystemInput";
    }
    Json event{
        {"mode", micOnly_ ? "micOnly" : "screen"},
        {"driverState", nexting::remote_mic::ToString(micPolicy_.driverState())},
        {"gateState", nexting::remote_mic::ToString(micPolicy_.gateState())},
        {"locked", micPolicy_.locked()},
        {"consumersActive", micPolicy_.consumersActive()},
        {"defaultInputNotice", notice},
        {"channelOpen", micChannelOpen_},
    };
    if (event != micStateReceipt_) {
      micStateReceipt_ = event;
      emit("peer.micState", nullptr, std::move(event));
    }
  }

  void onScreenLockChanged(bool locked) {
    if (!micEnabled_ || finishing_) return;
    applyMicActions(locked ? micPolicy_.onScreenLocked() : micPolicy_.onScreenUnlocked());
    if (locked) {
      restoreDefaultInputImmediately(/*includeManualPin=*/false);
    }
    emitMicState();
  }

  static gboolean onMicWatch(gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    if (self.finishing_ || !self.micEnabled_) {
      self.micWatch_ = 0;
      return G_SOURCE_REMOVE;
    }
    const auto prevPhase = self.micPolicy_.phase();
    const auto actions = self.micPolicy_.tick(monotonicSeconds());
    if (!actions.empty()) {
      self.applyMicActions(actions);
      bool keepaliveTimedOut = false;
      for (const auto& action : actions) {
        if (action.kind == nexting::remote_mic::RemoteMicGatePolicy::Action::Kind::EmitStatus &&
            action.status.has_value() &&
            action.status->reason == nexting::remote_mic::StopReason::KeepaliveTimeout) {
          keepaliveTimedOut = true;
        }
      }
      if (keepaliveTimedOut) {
        self.restoreDefaultInputImmediately(/*includeManualPin=*/false);
      } else if (prevPhase == nexting::remote_mic::RemoteMicGatePolicy::PhaseKind::DrainingTail &&
                 self.micPolicy_.phase() ==
                     nexting::remote_mic::RemoteMicGatePolicy::PhaseKind::Muted) {
        self.armTailRestoreTimer();
      }
      self.emitMicState();
    }
    return G_SOURCE_CONTINUE;
  }

  static gboolean onMicPoll(gpointer data) {
    auto& self = *static_cast<Peer*>(data);
    if (self.finishing_ || !self.micEnabled_) {
      self.micPollWatch_ = 0;
      return G_SOURCE_REMOVE;
    }
    self.refreshMicEnvironment(true);
    return G_SOURCE_CONTINUE;
  }

  static void onMicOpen(GstWebRTCDataChannel*, gpointer data) {
    static_cast<Peer*>(data)->post([](Peer& peer) {
      peer.micChannelOpen_ = true;
      // Unified P1: connected & muted keeps the user's original default microphone untouched.
      peer.refreshMicEnvironment(false);
      peer.sendMicBytes(nexting::remote_mic::EncodeHello(peer.micPolicy_.makeHello()));
      peer.emitMicState();
    });
  }

  static void onMicClose(GstWebRTCDataChannel*, gpointer data) {
    static_cast<Peer*>(data)->post([](Peer& peer) {
      peer.micChannelOpen_ = false;
      peer.applyMicActions(peer.micPolicy_.onTransportLost());
      peer.restoreDefaultInputImmediately(/*includeManualPin=*/true);
      peer.emitMicState();
    });
  }

  static void onMicError(GstWebRTCDataChannel*, GError*, gpointer data) {
    onMicClose(nullptr, data);
  }

  static void onMicData(GstWebRTCDataChannel*, GBytes* bytes, gpointer data) {
    if (!bytes) return;
    gsize size = 0;
    const auto* raw = static_cast<const uint8_t*>(g_bytes_get_data(bytes, &size));
    if (!raw || size == 0 || size > nexting::remote_mic::kMaxControlFrameBytes) return;
    std::vector<uint8_t> copy(raw, raw + size);
    // Never shed remote-mic control frames (optional=false) so fail-closed gate-close
    // frames are guaranteed delivery even under concurrent clipboard bursts.
    static_cast<Peer*>(data)->post([frame = std::move(copy)](Peer& peer) {
      peer.handleMicFrame(frame.data(), frame.size());
    }, size, false);
  }

  static void onMicString(GstWebRTCDataChannel*, const gchar* text, gpointer data) {
    if (!text) return;
    const size_t len = strnlen(text, nexting::remote_mic::kMaxControlFrameBytes + 1);
    if (len == 0 || len > nexting::remote_mic::kMaxControlFrameBytes) return;
    std::vector<uint8_t> copy(reinterpret_cast<const uint8_t*>(text),
                              reinterpret_cast<const uint8_t*>(text) + len);
    static_cast<Peer*>(data)->post([frame = std::move(copy)](Peer& peer) {
      peer.handleMicFrame(frame.data(), frame.size());
    }, len, false);
  }

  void handleMicFrame(const uint8_t* data, size_t size) {
    if (!micEnabled_ || !micChannelOpen_) return;
    const auto decoded = nexting::remote_mic::DecodeFrame(data, size);
    using Kind = nexting::remote_mic::DecodedFrame::Kind;
    switch (decoded.kind) {
      case Kind::Invalid:
      case Kind::Ignored:
      case Kind::Hello:
      case Kind::Status:
        return;
      case Kind::Probe: {
        if (!virtualMic_.isRunning() && peerCapabilities().mic) {
          auto owner = asyncOwner_;
          (void)virtualMic_.start([owner]() {
            std::lock_guard<std::mutex> lock(owner->mutex);
            if (owner->peer) {
              owner->peer->post([](Peer& peer) { peer.degradeMic(); });
            }
          });
        }
        refreshMicEnvironment(false);
        sendMicBytes(nexting::remote_mic::EncodeHello(micPolicy_.makeHello()));
        sendMicBytes(nexting::remote_mic::EncodeStatus(micPolicy_.makeStatus()));
        emitMicState();
        return;
      }
      case Kind::Keepalive: {
        applyMicActions(micPolicy_.handleKeepalive(decoded.keepalive, monotonicSeconds()));
        return;
      }
      case Kind::Gate: {
        const auto prevPhase = micPolicy_.phase();
        bool acceptedOpen = false;
        if (decoded.gate.open) {
          acceptedOpen = micPolicy_.canAcceptOpenGate(decoded.gate, std::nullopt);
          const bool isSameActiveTake =
              (prevPhase == nexting::remote_mic::RemoteMicGatePolicy::PhaseKind::ArmingHotkey ||
               prevPhase == nexting::remote_mic::RemoteMicGatePolicy::PhaseKind::Streaming) &&
              micPolicy_.activeTakeId() == std::optional<std::string>(decoded.gate.takeId);
          if (acceptedOpen) {
            cancelTailRestoreTimer();
            // Unified P1: reconcile any external 3rd-mic switch via refresh() first, then
            // unconditionally auto-switch on speak start (both micOnly & screen) before opening
            // the audio gate. If nexting-mic is still active (back-to-back PTT inside 180 ms grace
            // or manual pin), temporarySwitchActive() stays true and tryAutoSwitch is skipped with
            // zero PipeWire flap.
            if (!isSameActiveTake && defaultInputManager_) {
              const auto drv = virtualMic_.isRunning()
                                   ? nexting::remote_mic::DriverState::Ready
                                   : nexting::remote_mic::DriverState::Unavailable;
              nexting::remote_mic::DefaultInputHints hints;
              const auto snap = defaultInputManager_->refresh(drv, hints);
              if (!defaultInputManager_->temporarySwitchActive() &&
                  defaultInputManager_->tryAutoSwitch(drv, snap)) {
                (void)defaultInputManager_->refresh(drv, hints);
              }
              micPolicy_.setDefaultInputHintsSilently(hints);
            }
          }
        }
        applyMicActions(micPolicy_.handleGate(decoded.gate, std::nullopt, monotonicSeconds()));
        if (!decoded.gate.open &&
            prevPhase != nexting::remote_mic::RemoteMicGatePolicy::PhaseKind::Muted &&
            micPolicy_.phase() == nexting::remote_mic::RemoteMicGatePolicy::PhaseKind::Muted) {
          armTailRestoreTimer();
        } else if (decoded.gate.open && !acceptedOpen &&
                   prevPhase != nexting::remote_mic::RemoteMicGatePolicy::PhaseKind::Muted &&
                   micPolicy_.phase() ==
                       nexting::remote_mic::RemoteMicGatePolicy::PhaseKind::Muted) {
          restoreDefaultInputImmediately(/*includeManualPin=*/false);
        }
        emitMicState();
        return;
      }
    }
  }

  void handleMicControl(const Json& row, const Json& request) {
    const auto action = readText(row, "action", 32);
    bool applied = false;
    if (action == "mute") {
      applyMicActions(micPolicy_.onHostMuted());
      restoreDefaultInputImmediately(/*includeManualPin=*/false);
      applied = true;
    } else if (action == "switchDefaultInput") {
      cancelTailRestoreTimer();
      if (defaultInputManager_) {
        applied = defaultInputManager_->manualSwitch(micPolicy_.driverState());
        refreshMicEnvironment(true);
      }
    } else if (action == "restoreDefaultInput") {
      cancelTailRestoreTimer();
      if (defaultInputManager_) {
        applied = defaultInputManager_->restoreIfOwned(/*includeManualPin=*/true);
        refreshMicEnvironment(true);
      }
    } else if (action == "setAutoSwitch") {
      require(row.contains("enabled") && row["enabled"].is_boolean());
      if (defaultInputManager_) {
        defaultInputManager_->setAutoSwitchEnabled(row["enabled"].get<bool>());
        applied = true;
      }
    } else {
      require(false, "invalid_mic_control");
    }
    emitMicState();
    emit("peer.micControlApplied", request, {{"action", action}, {"applied", applied}});
  }

  static void onIncomingPad(GstElement*, GstPad* pad, gpointer data) {
    if (GST_PAD_DIRECTION(pad) != GST_PAD_SRC) return;
    auto* caps = gst_pad_get_current_caps(pad);
    if (!caps) caps = gst_pad_query_caps(pad, nullptr);
    bool isAudio = false;
    if (caps && !gst_caps_is_empty(caps)) {
      const auto* s = gst_caps_get_structure(caps, 0);
      const char* media = gst_structure_get_string(s, "media");
      isAudio = media && std::string_view(media) == "audio";
    }
    if (caps) gst_caps_unref(caps);
    if (!isAudio) return;

    auto* self = static_cast<Peer*>(data);
    {
      std::lock_guard<std::mutex> lock(self->micRxMutex_);
      if (!self->micEnabled_ || self->micRxClosed_.load(std::memory_order_acquire) || self->micRxBin_) {
        return;
      }
    }

    const char* desc =
        "queue max-size-buffers=8 max-size-bytes=0 max-size-time=0 leaky=downstream"
        " ! rtpopusdepay"
        " ! opusdec plc=true use-inband-fec=true"
        " ! audioconvert ! audioresample"
        " ! audio/x-raw,format=F32LE,rate=48000,channels=1,layout=interleaved"
        " ! appsink name=micsink emit-signals=true sync=false drop=true max-buffers=4";
    GError* error = nullptr;
    auto* bin = gst_parse_bin_from_description(desc, true, &error);
    if (error) g_error_free(error);
    if (!bin) return;
    gst_element_set_name(bin, "micrx");
    auto* sink = gst_bin_get_by_name(GST_BIN(bin), "micsink");
    if (!sink) {
      gst_object_unref(bin);
      return;
    }

    GstElement* attachedBin = nullptr;
    {
      std::lock_guard<std::mutex> lock(self->micRxMutex_);
      if (!self->micEnabled_ || self->micRxClosed_.load(std::memory_order_acquire) ||
          self->micRxBin_ || !self->pipeline_) {
        gst_object_unref(sink);
        gst_object_unref(bin);
        return;
      }
      if (!gst_bin_add(GST_BIN(self->pipeline_), bin)) {
        gst_object_unref(sink);
        gst_object_unref(bin);
        return;
      }
      auto* binSinkPad = gst_element_get_static_pad(bin, "sink");
      const bool linked = binSinkPad && gst_pad_link(pad, binSinkPad) == GST_PAD_LINK_OK;
      if (binSinkPad) gst_object_unref(binSinkPad);
      if (!linked) {
        gst_element_set_locked_state(bin, TRUE);
        gst_element_set_state(bin, GST_STATE_NULL);
        gst_bin_remove(GST_BIN(self->pipeline_), bin);
        gst_object_unref(sink);
        return;
      }
      g_signal_connect(sink, "new-sample", G_CALLBACK(onMicSample), self);
      self->micRxBin_ = GST_ELEMENT(gst_object_ref(bin));
      self->micSink_ = sink;
      attachedBin = GST_ELEMENT(gst_object_ref(bin));
    }
    (void)gst_element_sync_state_with_parent(attachedBin);
    gst_object_unref(attachedBin);
  }

  static GstFlowReturn onMicSample(GstElement* sink, gpointer data) {
    auto* self = static_cast<Peer*>(data);
    GstSample* sample = gst_app_sink_pull_sample(GST_APP_SINK(sink));
    if (!sample) return GST_FLOW_OK;
    if (self->micRxClosed_.load(std::memory_order_acquire)) {
      gst_sample_unref(sample);
      return GST_FLOW_OK;
    }
    GstBuffer* buffer = gst_sample_get_buffer(sample);
    if (buffer) {
      GstMapInfo map{};
      if (gst_buffer_map(buffer, &map, GST_MAP_READ)) {
        const size_t count = map.size / sizeof(float);
        if (count > 0) {
          self->virtualMic_.pushPcm(reinterpret_cast<const float*>(map.data), count);
        }
        gst_buffer_unmap(buffer, &map);
      }
    }
    gst_sample_unref(sample);
    return GST_FLOW_OK;
  }

  GMainLoop* loop_;
  std::shared_ptr<AsyncOwner> asyncOwner_;
  guint stdinWatch_ = 0;
  guint stdoutWatch_ = 0;
  guint busWatch_ = 0;
  guint callbackWatch_ = 0;
  guint offerWatch_ = 0;
  guint statsWatch_ = 0;
  bool statsInFlight_ = false;
  int status_ = 0;
  bool finishing_ = false;
  std::string input_;
  std::deque<std::pair<std::string, bool>> output_;
  size_t outputBytes_ = 0;
  size_t outputOffset_ = 0;
  std::mutex callbackMutex_;
  std::deque<std::pair<std::function<void(Peer&)>, size_t>> callbacks_;
  size_t callbackBytes_ = 0;
  bool callbackOverflow_ = false;

  Identity identity_;
  bool bound_ = false;
  bool created_ = false;
  bool hosting_ = true;
  bool terminalReady_ = false;
  TerminalLane terminalControl_, terminalOutput_;
  std::unique_ptr<TerminalWire> terminal_;
  bool fileOnly_ = false;
  bool micOnly_ = false;
  bool micEnabled_ = false;
  bool micChannelOpen_ = false;
  bool fileOpen_ = false;
  bool filePaused_ = false;
  bool controlOpen_ = false, motionOpen_ = false, connected_ = false, hasVideoPacket_ = false;
  bool inputReady_ = false, inputConsumed_ = false;
  int canvasWidth_ = 0, canvasHeight_ = 0;
  int captureFps_ = 30;
  nexting::video_adaptive::Preset initialPreset_ = nexting::video_adaptive::Preset::Auto;
  std::optional<int> initialViewportLongestEdge_;
  nexting::video_adaptive::ProgressiveAdaptivePolicy videoAdaptive_;
  std::optional<nexting::video_adaptive::ReceiverFeedback> pendingFeedback_;
  uint64_t lastFeedbackSequence_ = 0;
  int64_t lastFeedbackMs_ = 0;
  bool playoutLimited_ = false, decodeLimited_ = false, remoteThermalLimited_ = false;
  std::atomic<uint64_t> capturedVideoFrames_{0}, encodedVideoFrames_{0};
  uint64_t lastEncodedVideoFrames_ = 0, lastVideoBytesSent_ = 0;
  int64_t lastStatsMs_ = 0;
  int lastAppliedFps_ = 0, lastAppliedBitrateKbps_ = 0, lastAppliedScaledW_ = 0, lastAppliedScaledH_ = 0;
  uint64_t inputEpoch_ = 0;
  std::set<std::string> requests_;
  std::deque<std::string> requestOrder_;
  std::vector<Candidate> candidates_;
  std::vector<std::string> localMids_, remoteMids_;
  std::deque<Bytes> fileQueue_;
  size_t fileBytes_ = 0;
  Json displays_;
  Json offerRequest_;
  gint64 offerDeadline_ = 0;
  gint64 audioOfferDeadline_ = 0;

  std::unique_ptr<PortalSession> portal_;
  std::unique_ptr<PortalInput> inputDevice_;
  GstElement* pipeline_ = nullptr;
  GstElement* rtc_ = nullptr;
  GstElement* videoCanvas_ = nullptr;
  GstElement* videoScale_ = nullptr;
  GstElement* videoEnc_ = nullptr;
  GstPad* videoPad_ = nullptr;
  GstElement* audioBin_ = nullptr;
  GstElement* audioSrc_ = nullptr;
  GstPad* audioPad_ = nullptr;
  GstPad* audioSinkPad_ = nullptr;
  bool audioRequested_ = false;
  bool audioStopped_ = true;
  bool audioPendingStop_ = false;
  bool audioBinRemoved_ = false;
  std::atomic<bool> audioDegraded_{false};
  std::atomic<bool> audioMonitorVerified_{false};
  std::atomic<uint64_t> audioCapturedFrames_{0}, audioAudibleFrames_{0};
  uint64_t lastAudioPacketsSent_ = 0, lastAudioBytesSent_ = 0;
  std::string audioState_ = "disabled";
  std::string audioCaptureMode_ = "none";
  std::string audioError_ = "none";
  Json audioReceipt_;
  GstWebRTCDataChannel* control_ = nullptr;
  GstWebRTCDataChannel* motion_ = nullptr;
  GstWebRTCDataChannel* file_ = nullptr;
  GstWebRTCDataChannel* clipboardChannel_ = nullptr;
  guint clipboardWatch_ = 0;
  bool clipboardRequested_ = false;
  Json clipboardReceipt_;
  std::unique_ptr<ClipboardHost> clipboard_;
  GstWebRTCDataChannel* micChannel_ = nullptr;
  GstWebRTCRTPTransceiver* micTransceiver_ = nullptr;
  mutable std::mutex micRxMutex_;
  std::atomic<bool> micRxClosed_{false};
  GstElement* micRxBin_ = nullptr;
  GstElement* micSink_ = nullptr;
  guint micWatch_ = 0;
  guint micPollWatch_ = 0;
  guint micRestoreWatch_ = 0;
  Json micStateReceipt_;
  nexting::remote_mic::RemoteMicGatePolicy micPolicy_;
  LinuxVirtualMicPipeline virtualMic_;
  std::unique_ptr<LinuxDefaultInputManager> defaultInputManager_;
  std::unique_ptr<LinuxScreenLockMonitor> screenLockMonitor_;
};

}  // namespace

PeerCapabilities peerCapabilities() {
  const bool files = hasElements({"webrtcbin", "nicesrc", "nicesink", "dtlssrtpenc", "dtlssrtpdec", "sctpenc", "sctpdec"});
  const bool video = files && hasElements({"pipewiresrc", "queue", "videorate", "videoscale", "capsfilter", "videoconvert", "x264enc", "rtph264pay"});
  const bool audio = files && hasElements({"pulsesrc", "audioconvert", "audioresample", "capsfilter", "opusenc", "rtpopuspay"});
  const bool mic = files && hasElements({"rtpopusdepay", "opusdec", "audioconvert", "audioresample", "appsink", "appsrc", "pipewiresink"});
  return {files, video, audio, mic};
}

int servePeer() {
  const pid_t owner = getppid();
  if (owner <= 1 || std::signal(SIGTERM, SIG_DFL) == SIG_ERR) return 1;
  sigset_t signals;
  sigemptyset(&signals);
  sigaddset(&signals, SIGTERM);
  if (sigprocmask(SIG_UNBLOCK, &signals, nullptr) != 0 ||
      prctl(PR_SET_PDEATHSIG, SIGTERM) != 0 || getppid() != owner) return 1;
  gst_init(nullptr, nullptr);
  return Peer().run();
}

}  // namespace nexting::linux_remote
