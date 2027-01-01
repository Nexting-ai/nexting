#pragma once

// Portable C++17 Remote Virtual Microphone wire codec, fail-closed gate state
// machine, and default-input backup/restore policy for Windows Host (Wave 4).
//
// Zero Win32 headers: compiles and unit-tests cleanly on both Windows MSVC
// (/W4 /WX) and macOS/Linux clang++ (-Wall -Wextra -Werror).
//
// Wire contract matches RemoteMicWire.swift (macOS MVP + PR A A2 Upgraded):
// - Channel label: "remote-mic" (ordered, reliable, negotiated = false)
// - Control frames: 0x01 + UTF-8 JSON object (<= 16 KiB total)
// - Reserved audio frames: 0x02 + payload (safely ignored in v1)

#include <algorithm>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "json.hpp"

namespace nexting::virtual_mic {

inline constexpr const char *kChannelLabel = "remote-mic";
inline constexpr const char *kDeviceName = "Nexting Mic";
inline constexpr int kProtocolVersion = 1;
inline constexpr int kSampleRate = 48000;
inline constexpr int kChannels = 1;
inline constexpr uint8_t kControlFrameTag = 0x01u;
inline constexpr uint8_t kReservedAudioTag = 0x02u;
inline constexpr size_t kMaxControlFrameBytes = 16u * 1024u;
inline constexpr double kKeepaliveTimeoutSeconds = 3.0;
inline constexpr double kTailRestoreGraceSec = 0.180;
inline constexpr int kMaxPreDelayMs = 500;
inline constexpr int kMaxPostDelayMs = 800;
inline constexpr uint16_t kMaxKeyCode = 127u;
inline constexpr uint16_t kAllowedModifiersMask =
    0x3Fu; // 6 bits: shift/ctrl/opt/cmd/caps/fn
inline constexpr size_t kMaxTakeIdBytes = 64u;
inline constexpr uint64_t kMaxSafeInteger = 9007199254740991ULL;

// RemoteKeyModifiers bit positions matching RemoteKeyModifiers.swift.
inline constexpr uint16_t kModShift = 1u << 0;
inline constexpr uint16_t kModControl = 1u << 1;
inline constexpr uint16_t kModOptionAlt = 1u << 2;
inline constexpr uint16_t kModCommandWin = 1u << 3;

enum class DriverState { Ready, NotInstalled, Unavailable };
enum class GateState { Muted, Streaming };
enum class GateMode { Ptt, Latch };
enum class HotkeyMode { Hold, Toggle };

enum class StopReason {
  KeepaliveTimeout,
  ScreenLocked,
  DriverNotInstalled,
  DriverIOError,
  InputUnavailable,
  Disconnected,
  HotkeyForbidden,
  HostMuted,
};

inline const char *ToString(DriverState state) {
  switch (state) {
  case DriverState::Ready:
    return "ready";
  case DriverState::NotInstalled:
    return "not_installed";
  case DriverState::Unavailable:
    return "unavailable";
  }
  return "unavailable";
}

inline std::optional<DriverState> ParseDriverState(std::string_view value) {
  if (value == "ready")
    return DriverState::Ready;
  if (value == "not_installed")
    return DriverState::NotInstalled;
  if (value == "unavailable")
    return DriverState::Unavailable;
  return std::nullopt;
}

inline const char *ToString(GateState state) {
  return state == GateState::Streaming ? "streaming" : "muted";
}

inline std::optional<GateState> ParseGateState(std::string_view value) {
  if (value == "muted")
    return GateState::Muted;
  if (value == "streaming")
    return GateState::Streaming;
  return std::nullopt;
}

inline const char *ToString(GateMode mode) {
  return mode == GateMode::Latch ? "latch" : "ptt";
}

inline std::optional<GateMode> ParseGateMode(std::string_view value) {
  if (value == "ptt")
    return GateMode::Ptt;
  if (value == "latch")
    return GateMode::Latch;
  return std::nullopt;
}

inline const char *ToString(HotkeyMode mode) {
  return mode == HotkeyMode::Toggle ? "toggle" : "hold";
}

inline std::optional<HotkeyMode> ParseHotkeyMode(std::string_view value) {
  if (value == "hold")
    return HotkeyMode::Hold;
  if (value == "toggle")
    return HotkeyMode::Toggle;
  return std::nullopt;
}

inline const char *ToString(StopReason reason) {
  switch (reason) {
  case StopReason::KeepaliveTimeout:
    return "keepalive_timeout";
  case StopReason::ScreenLocked:
    return "screen_locked";
  case StopReason::DriverNotInstalled:
    return "driver_not_installed";
  case StopReason::DriverIOError:
    return "driver_io_error";
  case StopReason::InputUnavailable:
    return "input_unavailable";
  case StopReason::Disconnected:
    return "disconnected";
  case StopReason::HotkeyForbidden:
    return "hotkey_forbidden";
  case StopReason::HostMuted:
    return "host_muted";
  }
  return "disconnected";
}

inline std::optional<StopReason> ParseStopReason(std::string_view value) {
  if (value == "keepalive_timeout")
    return StopReason::KeepaliveTimeout;
  if (value == "screen_locked")
    return StopReason::ScreenLocked;
  if (value == "driver_not_installed")
    return StopReason::DriverNotInstalled;
  if (value == "driver_io_error")
    return StopReason::DriverIOError;
  if (value == "input_unavailable")
    return StopReason::InputUnavailable;
  if (value == "disconnected")
    return StopReason::Disconnected;
  if (value == "hotkey_forbidden")
    return StopReason::HotkeyForbidden;
  if (value == "host_muted")
    return StopReason::HostMuted;
  return std::nullopt;
}

inline bool IsValidTakeId(std::string_view takeId) {
  return !takeId.empty() && takeId.size() <= kMaxTakeIdBytes &&
         takeId.find('\0') == std::string_view::npos;
}

struct HotkeySpec {
  uint16_t keyCode = 0;
  uint16_t modifiers = 0;
  HotkeyMode mode = HotkeyMode::Hold;
  int preDelayMs = 0;
  int postDelayMs = 0;

  static int ClampPreDelay(int v) { return std::clamp(v, 0, kMaxPreDelayMs); }
  static int ClampPostDelay(int v) { return std::clamp(v, 0, kMaxPostDelayMs); }

  // Reject destructive OS shortcuts across both macOS and Windows Carbon
  // keyCodes:
  // - Cmd+Q (12 + Command) / Cmd+Opt+Esc (53 + Command|Option)
  // - Alt+F4 (118 + Alt)
  // - Win+L (37 + Command/Win)
  // - Ctrl+Alt+Delete (117 + Control|Alt)
  // - Ctrl+Shift+Esc (53 + Control|Shift)
  // - Fn/Globe (63) has no standard Win32 virtual key
  bool IsDangerousOrUnsupportedOnWindows() const {
    if (keyCode == 63u)
      return true;
    if (keyCode == 12u && (modifiers & kModCommandWin))
      return true;
    if (keyCode == 53u && (modifiers & (kModCommandWin | kModOptionAlt)) ==
                              (kModCommandWin | kModOptionAlt))
      return true;
    if (keyCode == 118u && (modifiers & kModOptionAlt))
      return true;
    if (keyCode == 37u && (modifiers & kModCommandWin))
      return true;
    if (keyCode == 117u && (modifiers & (kModControl | kModOptionAlt)) ==
                               (kModControl | kModOptionAlt))
      return true;
    if (keyCode == 53u &&
        (modifiers & (kModControl | kModShift)) == (kModControl | kModShift))
      return true;
    return false;
  }

  bool operator==(const HotkeySpec &o) const {
    return keyCode == o.keyCode && modifiers == o.modifiers && mode == o.mode &&
           preDelayMs == o.preDelayMs && postDelayMs == o.postDelayMs;
  }
};

struct DefaultInputHints {
  std::optional<bool> defaultInputIsNextingMic;
  std::optional<bool> defaultInputAutoSwitched;
  std::optional<bool> defaultInputBusy;

  bool operator==(const DefaultInputHints &o) const {
    return defaultInputIsNextingMic == o.defaultInputIsNextingMic &&
           defaultInputAutoSwitched == o.defaultInputAutoSwitched &&
           defaultInputBusy == o.defaultInputBusy;
  }
};

struct HelloMessage {
  std::string deviceName = kDeviceName;
  DriverState driverState = DriverState::NotInstalled;
  int sampleRate = kSampleRate;
  int channels = kChannels;
  bool supportsHotkey = false;
  bool locked = false;
  bool consumersActive = false;
  DefaultInputHints defaultInput{};
};

struct StatusMessage {
  DriverState driverState = DriverState::NotInstalled;
  GateState gateState = GateState::Muted;
  std::optional<std::string> activeTakeId;
  bool hotkeyHeld = false;
  bool locked = false;
  bool consumersActive = false;
  std::optional<StopReason> reason;
  DefaultInputHints defaultInput{};
};

struct GateMessage {
  std::string takeId;
  bool open = false;
  GateMode mode = GateMode::Ptt;
  std::optional<uint64_t> inputEpoch;
  std::optional<HotkeySpec> hotkey;
};

struct KeepaliveMessage {
  std::string takeId;
  uint64_t seq = 0;
};

struct DecodedMessage {
  enum class Kind { Hello, Status, Gate, Keepalive, Probe, Ignored };
  Kind kind = Kind::Ignored;
  HelloMessage hello;
  StatusMessage status;
  GateMessage gate;
  KeepaliveMessage keepalive;
};

inline std::optional<std::string> EncodeFrame(const nlohmann::json &payload) {
  const std::string body = payload.dump();
  if (body.size() + 1u > kMaxControlFrameBytes)
    return std::nullopt;
  std::string frame;
  frame.reserve(body.size() + 1u);
  frame.push_back(static_cast<char>(kControlFrameTag));
  frame.append(body);
  return frame;
}

inline std::optional<std::string> EncodeHello(const HelloMessage &msg) {
  if (msg.deviceName.empty() || msg.deviceName.size() > 128u ||
      msg.sampleRate <= 0 || msg.channels < 1 || msg.channels > 2) {
    return std::nullopt;
  }
  nlohmann::json j = {
      {"channels", msg.channels},
      {"consumersActive", msg.consumersActive},
      {"deviceName", msg.deviceName},
      {"driverState", ToString(msg.driverState)},
      {"locked", msg.locked},
      {"sampleRate", msg.sampleRate},
      {"supportsHotkey", msg.supportsHotkey},
      {"type", "mic.hello"},
      {"v", kProtocolVersion},
  };
  if (msg.defaultInput.defaultInputIsNextingMic.has_value()) {
    j["defaultInputIsNextingMic"] = *msg.defaultInput.defaultInputIsNextingMic;
  }
  if (msg.defaultInput.defaultInputAutoSwitched.has_value()) {
    j["defaultInputAutoSwitched"] = *msg.defaultInput.defaultInputAutoSwitched;
  }
  if (msg.defaultInput.defaultInputBusy.has_value()) {
    j["defaultInputBusy"] = *msg.defaultInput.defaultInputBusy;
  }
  return EncodeFrame(j);
}

inline std::optional<std::string> EncodeStatus(const StatusMessage &msg) {
  if (msg.activeTakeId.has_value() && !IsValidTakeId(*msg.activeTakeId)) {
    return std::nullopt;
  }
  nlohmann::json j = {
      {"activeTakeId", msg.activeTakeId.has_value()
                           ? nlohmann::json(*msg.activeTakeId)
                           : nlohmann::json(nullptr)},
      {"consumersActive", msg.consumersActive},
      {"driverState", ToString(msg.driverState)},
      {"gateState", ToString(msg.gateState)},
      {"hotkeyHeld", msg.hotkeyHeld},
      {"locked", msg.locked},
      {"reason", msg.reason.has_value() ? nlohmann::json(ToString(*msg.reason))
                                        : nlohmann::json(nullptr)},
      {"type", "mic.status"},
      {"v", kProtocolVersion},
  };
  if (msg.defaultInput.defaultInputIsNextingMic.has_value()) {
    j["defaultInputIsNextingMic"] = *msg.defaultInput.defaultInputIsNextingMic;
  }
  if (msg.defaultInput.defaultInputAutoSwitched.has_value()) {
    j["defaultInputAutoSwitched"] = *msg.defaultInput.defaultInputAutoSwitched;
  }
  if (msg.defaultInput.defaultInputBusy.has_value()) {
    j["defaultInputBusy"] = *msg.defaultInput.defaultInputBusy;
  }
  return EncodeFrame(j);
}

inline std::optional<std::string> EncodeGate(const GateMessage &msg) {
  if (!IsValidTakeId(msg.takeId))
    return std::nullopt;
  if (msg.inputEpoch.has_value() && *msg.inputEpoch > kMaxSafeInteger)
    return std::nullopt;
  nlohmann::json j = {
      {"mode", ToString(msg.mode)}, {"open", msg.open},
      {"takeId", msg.takeId},       {"type", "mic.gate"},
      {"v", kProtocolVersion},
  };
  if (msg.inputEpoch.has_value())
    j["inputEpoch"] = *msg.inputEpoch;
  if (msg.hotkey.has_value()) {
    if (msg.hotkey->keyCode > kMaxKeyCode ||
        (msg.hotkey->modifiers & ~kAllowedModifiersMask) != 0u) {
      return std::nullopt;
    }
    j["hotkey"] = {
        {"keyCode", static_cast<int>(msg.hotkey->keyCode)},
        {"mode", ToString(msg.hotkey->mode)},
        {"modifiers", static_cast<int>(msg.hotkey->modifiers)},
        {"postDelayMs", HotkeySpec::ClampPostDelay(msg.hotkey->postDelayMs)},
        {"preDelayMs", HotkeySpec::ClampPreDelay(msg.hotkey->preDelayMs)},
    };
  }
  return EncodeFrame(j);
}

inline std::optional<std::string> EncodeKeepalive(const KeepaliveMessage &msg) {
  if (!IsValidTakeId(msg.takeId) || msg.seq > kMaxSafeInteger)
    return std::nullopt;
  return EncodeFrame({
      {"seq", msg.seq},
      {"takeId", msg.takeId},
      {"type", "mic.keepalive"},
      {"v", kProtocolVersion},
  });
}

inline std::optional<std::string> EncodeProbe() {
  return EncodeFrame({{"type", "mic.probe"}, {"v", kProtocolVersion}});
}

inline std::optional<uint64_t> ReadSafeUint(const nlohmann::json &obj,
                                            const char *key) {
  if (!obj.contains(key))
    return std::nullopt;
  const auto &v = obj.at(key);
  if (v.is_number_unsigned()) {
    const auto u = v.get<uint64_t>();
    return u <= kMaxSafeInteger ? std::optional<uint64_t>(u) : std::nullopt;
  }
  if (v.is_number_integer()) {
    const auto s = v.get<int64_t>();
    if (s < 0 || static_cast<uint64_t>(s) > kMaxSafeInteger)
      return std::nullopt;
    return static_cast<uint64_t>(s);
  }
  return std::nullopt;
}

inline std::optional<DecodedMessage> DecodeFrame(std::string_view raw) {
  if (raw.empty())
    return std::nullopt;
  const auto tag = static_cast<uint8_t>(raw.front());
  if (tag == kReservedAudioTag) {
    DecodedMessage out;
    out.kind = DecodedMessage::Kind::Ignored;
    return out;
  }
  if (tag != kControlFrameTag || raw.size() > kMaxControlFrameBytes) {
    return std::nullopt;
  }

  const auto body = raw.substr(1u);
  const auto parsed =
      nlohmann::json::parse(body.begin(), body.end(), nullptr, false);
  if (parsed.is_discarded() || !parsed.is_object())
    return std::nullopt;
  if (!parsed.contains("type") || !parsed["type"].is_string())
    return std::nullopt;
  const std::string type = parsed["type"].get<std::string>();

  if (type == "mic.probe") {
    if (!parsed.contains("v") || !parsed["v"].is_number_integer() ||
        parsed["v"].get<int>() != kProtocolVersion) {
      return std::nullopt;
    }
    DecodedMessage out;
    out.kind = DecodedMessage::Kind::Probe;
    return out;
  }

  if (type == "mic.keepalive") {
    if (!parsed.contains("v") || !parsed["v"].is_number_integer() ||
        parsed["v"].get<int>() != kProtocolVersion) {
      return std::nullopt;
    }
    if (!parsed.contains("takeId") || !parsed["takeId"].is_string())
      return std::nullopt;
    const auto takeId = parsed["takeId"].get<std::string>();
    const auto seq = ReadSafeUint(parsed, "seq");
    if (!IsValidTakeId(takeId) || !seq.has_value())
      return std::nullopt;
    DecodedMessage out;
    out.kind = DecodedMessage::Kind::Keepalive;
    out.keepalive = KeepaliveMessage{takeId, *seq};
    return out;
  }

  if (type == "mic.gate") {
    if (!parsed.contains("v") || !parsed["v"].is_number_integer() ||
        parsed["v"].get<int>() != kProtocolVersion) {
      return std::nullopt;
    }
    if (!parsed.contains("takeId") || !parsed["takeId"].is_string() ||
        !parsed.contains("open") || !parsed["open"].is_boolean() ||
        !parsed.contains("mode") || !parsed["mode"].is_string()) {
      return std::nullopt;
    }
    const auto takeId = parsed["takeId"].get<std::string>();
    const auto mode = ParseGateMode(parsed["mode"].get<std::string>());
    if (!IsValidTakeId(takeId) || !mode.has_value())
      return std::nullopt;

    GateMessage gate;
    gate.takeId = takeId;
    gate.open = parsed["open"].get<bool>();
    gate.mode = *mode;

    if (parsed.contains("inputEpoch") && !parsed["inputEpoch"].is_null()) {
      const auto epoch = ReadSafeUint(parsed, "inputEpoch");
      if (!epoch.has_value())
        return std::nullopt;
      gate.inputEpoch = *epoch;
    }

    if (parsed.contains("hotkey") && !parsed["hotkey"].is_null()) {
      const auto &hk = parsed["hotkey"];
      if (!hk.is_object() || !hk.contains("keyCode") ||
          !hk["keyCode"].is_number_integer() || !hk.contains("modifiers") ||
          !hk["modifiers"].is_number_integer() || !hk.contains("mode") ||
          !hk["mode"].is_string() || !hk.contains("preDelayMs") ||
          !hk["preDelayMs"].is_number_integer() ||
          !hk.contains("postDelayMs") ||
          !hk["postDelayMs"].is_number_integer()) {
        return std::nullopt;
      }
      const int kc = hk["keyCode"].get<int>();
      const int mods = hk["modifiers"].get<int>();
      const auto hkMode = ParseHotkeyMode(hk["mode"].get<std::string>());
      if (kc < 0 || kc > static_cast<int>(kMaxKeyCode) || mods < 0 ||
          mods > static_cast<int>(kAllowedModifiersMask) ||
          !hkMode.has_value()) {
        return std::nullopt;
      }
      HotkeySpec spec;
      spec.keyCode = static_cast<uint16_t>(kc);
      spec.modifiers = static_cast<uint16_t>(mods);
      spec.mode = *hkMode;
      spec.preDelayMs = HotkeySpec::ClampPreDelay(hk["preDelayMs"].get<int>());
      spec.postDelayMs =
          HotkeySpec::ClampPostDelay(hk["postDelayMs"].get<int>());
      gate.hotkey = spec;
    }

    DecodedMessage out;
    out.kind = DecodedMessage::Kind::Gate;
    out.gate = std::move(gate);
    return out;
  }

  if (type == "mic.hello") {
    if (!parsed.contains("v") || !parsed["v"].is_number_integer() ||
        parsed["v"].get<int>() != kProtocolVersion) {
      return std::nullopt;
    }
    if (!parsed.contains("deviceName") || !parsed["deviceName"].is_string() ||
        !parsed.contains("driverState") || !parsed["driverState"].is_string() ||
        !parsed.contains("sampleRate") ||
        !parsed["sampleRate"].is_number_integer() ||
        !parsed.contains("channels") ||
        !parsed["channels"].is_number_integer() ||
        !parsed.contains("supportsHotkey") ||
        !parsed["supportsHotkey"].is_boolean() || !parsed.contains("locked") ||
        !parsed["locked"].is_boolean() || !parsed.contains("consumersActive") ||
        !parsed["consumersActive"].is_boolean()) {
      return std::nullopt;
    }
    const auto driverState =
        ParseDriverState(parsed["driverState"].get<std::string>());
    const auto deviceName = parsed["deviceName"].get<std::string>();
    const int rate = parsed["sampleRate"].get<int>();
    const int ch = parsed["channels"].get<int>();
    if (!driverState.has_value() || deviceName.empty() ||
        deviceName.size() > 128u || rate <= 0 || ch < 1 || ch > 2) {
      return std::nullopt;
    }
    HelloMessage hello;
    hello.deviceName = deviceName;
    hello.driverState = *driverState;
    hello.sampleRate = rate;
    hello.channels = ch;
    hello.supportsHotkey = parsed["supportsHotkey"].get<bool>();
    hello.locked = parsed["locked"].get<bool>();
    hello.consumersActive = parsed["consumersActive"].get<bool>();
    if (parsed.contains("defaultInputIsNextingMic") &&
        parsed["defaultInputIsNextingMic"].is_boolean()) {
      hello.defaultInput.defaultInputIsNextingMic =
          parsed["defaultInputIsNextingMic"].get<bool>();
    }
    if (parsed.contains("defaultInputAutoSwitched") &&
        parsed["defaultInputAutoSwitched"].is_boolean()) {
      hello.defaultInput.defaultInputAutoSwitched =
          parsed["defaultInputAutoSwitched"].get<bool>();
    }
    if (parsed.contains("defaultInputBusy") &&
        parsed["defaultInputBusy"].is_boolean()) {
      hello.defaultInput.defaultInputBusy =
          parsed["defaultInputBusy"].get<bool>();
    }
    DecodedMessage out;
    out.kind = DecodedMessage::Kind::Hello;
    out.hello = std::move(hello);
    return out;
  }

  if (type == "mic.status") {
    if (!parsed.contains("v") || !parsed["v"].is_number_integer() ||
        parsed["v"].get<int>() != kProtocolVersion) {
      return std::nullopt;
    }
    if (!parsed.contains("driverState") || !parsed["driverState"].is_string() ||
        !parsed.contains("gateState") || !parsed["gateState"].is_string() ||
        !parsed.contains("hotkeyHeld") || !parsed["hotkeyHeld"].is_boolean() ||
        !parsed.contains("locked") || !parsed["locked"].is_boolean() ||
        !parsed.contains("consumersActive") ||
        !parsed["consumersActive"].is_boolean()) {
      return std::nullopt;
    }
    const auto driverState =
        ParseDriverState(parsed["driverState"].get<std::string>());
    const auto gateState =
        ParseGateState(parsed["gateState"].get<std::string>());
    if (!driverState.has_value() || !gateState.has_value())
      return std::nullopt;

    StatusMessage status;
    status.driverState = *driverState;
    status.gateState = *gateState;
    status.hotkeyHeld = parsed["hotkeyHeld"].get<bool>();
    status.locked = parsed["locked"].get<bool>();
    status.consumersActive = parsed["consumersActive"].get<bool>();
    if (parsed.contains("activeTakeId") && !parsed["activeTakeId"].is_null()) {
      if (!parsed["activeTakeId"].is_string())
        return std::nullopt;
      const auto tid = parsed["activeTakeId"].get<std::string>();
      if (!IsValidTakeId(tid))
        return std::nullopt;
      status.activeTakeId = tid;
    }
    if (parsed.contains("reason") && !parsed["reason"].is_null()) {
      if (!parsed["reason"].is_string())
        return std::nullopt;
      const auto r = ParseStopReason(parsed["reason"].get<std::string>());
      if (!r.has_value())
        return std::nullopt;
      status.reason = *r;
    }
    if (parsed.contains("defaultInputIsNextingMic") &&
        parsed["defaultInputIsNextingMic"].is_boolean()) {
      status.defaultInput.defaultInputIsNextingMic =
          parsed["defaultInputIsNextingMic"].get<bool>();
    }
    if (parsed.contains("defaultInputAutoSwitched") &&
        parsed["defaultInputAutoSwitched"].is_boolean()) {
      status.defaultInput.defaultInputAutoSwitched =
          parsed["defaultInputAutoSwitched"].get<bool>();
    }
    if (parsed.contains("defaultInputBusy") &&
        parsed["defaultInputBusy"].is_boolean()) {
      status.defaultInput.defaultInputBusy =
          parsed["defaultInputBusy"].get<bool>();
    }
    DecodedMessage out;
    out.kind = DecodedMessage::Kind::Status;
    out.status = std::move(status);
    return out;
  }

  // Forward-compatible: unknown message types are silently ignored.
  DecodedMessage out;
  out.kind = DecodedMessage::Kind::Ignored;
  return out;
}

class GatePolicy {
public:
  enum class Phase { Muted, ArmingHotkey, Streaming, DrainingTail };

  struct Action {
    enum class Kind {
      PressHotkey,
      ReleaseHotkey,
      OpenAudioGate,
      CloseAudioGate,
      FlushSilence,
      EmitStatus,
    };
    Kind kind;
    std::optional<HotkeySpec> hotkey;
    std::optional<StatusMessage> status;
  };

  GatePolicy(DriverState driverState = DriverState::NotInstalled,
             bool locked = false, bool consumersActive = false,
             bool supportsHotkey = false,
             double keepaliveTimeoutSec = kKeepaliveTimeoutSeconds)
      : driverState_(driverState), locked_(locked),
        consumersActive_(consumersActive), supportsHotkey_(supportsHotkey),
        keepaliveTimeoutSec_(keepaliveTimeoutSec) {}

  Phase CurrentPhase() const { return phase_; }
  DriverState CurrentDriverState() const { return driverState_; }
  bool IsLocked() const { return locked_; }
  bool ConsumersActive() const { return consumersActive_; }
  bool SupportsHotkey() const { return supportsHotkey_; }
  bool HotkeyHeld() const { return hotkeyHeld_; }
  bool IsAudioGateOpen() const { return phase_ == Phase::Streaming; }
  GateState CurrentGateState() const {
    return phase_ == Phase::Muted ? GateState::Muted : GateState::Streaming;
  }
  std::optional<std::string> ActiveTakeId() const {
    return phase_ == Phase::Muted ? std::nullopt
                                  : std::optional<std::string>(takeId_);
  }

  HelloMessage MakeHello() const {
    HelloMessage h;
    h.deviceName = kDeviceName;
    h.driverState = driverState_;
    h.sampleRate = kSampleRate;
    h.channels = kChannels;
    h.supportsHotkey = supportsHotkey_;
    h.locked = locked_;
    h.consumersActive = consumersActive_;
    h.defaultInput = defaultInput_;
    return h;
  }

  StatusMessage
  MakeStatus(std::optional<StopReason> reason = std::nullopt) const {
    StatusMessage s;
    s.driverState = driverState_;
    s.gateState = CurrentGateState();
    s.activeTakeId = ActiveTakeId();
    s.hotkeyHeld = hotkeyHeld_;
    s.locked = locked_;
    s.consumersActive = consumersActive_;
    s.reason = reason;
    s.defaultInput = defaultInput_;
    return s;
  }

  // Pure pre-check matching HandleOpenGate's fail-closed rules so callers can
  // avoid triggering deferred default-input switching on rejected open gates.
  bool CanAcceptOpenGate(const GateMessage &gate,
                         std::optional<uint64_t> currentInputEpoch) const {
    return gate.open &&
           !OpenGateRejectionReason(gate, currentInputEpoch).has_value();
  }

  std::vector<Action> HandleGate(const GateMessage &gate,
                                 std::optional<uint64_t> currentInputEpoch,
                                 double nowSec) {
    if (gate.open)
      return HandleOpenGate(gate, currentInputEpoch, nowSec);
    return HandleCloseGate(gate, nowSec);
  }

  std::vector<Action> HandleKeepalive(const KeepaliveMessage &ka,
                                      double nowSec) {
    if ((phase_ == Phase::ArmingHotkey || phase_ == Phase::Streaming) &&
        takeId_ == ka.takeId) {
      lastKeepaliveAt_ = nowSec;
    }
    return {};
  }

  std::vector<Action> Tick(double nowSec) {
    switch (phase_) {
    case Phase::Muted:
      return {};
    case Phase::ArmingHotkey:
      if (nowSec - lastKeepaliveAt_ >= keepaliveTimeoutSec_) {
        return ForceClose(StopReason::KeepaliveTimeout);
      }
      if (nowSec >= deadlineAt_) {
        phase_ = Phase::Streaming;
        return {
            Action{Action::Kind::OpenAudioGate, std::nullopt, std::nullopt},
            Action{Action::Kind::EmitStatus, std::nullopt, MakeStatus()},
        };
      }
      return {};
    case Phase::Streaming:
      if (nowSec - lastKeepaliveAt_ >= keepaliveTimeoutSec_) {
        return ForceClose(StopReason::KeepaliveTimeout);
      }
      return {};
    case Phase::DrainingTail:
      if (nowSec < deadlineAt_)
        return {};
      {
        const auto hk = activeHotkey_;
        phase_ = Phase::Muted;
        takeId_.clear();
        hotkeyHeld_ = false;
        activeHotkey_.reset();
        std::vector<Action> actions;
        if (hk.has_value()) {
          actions.push_back(
              Action{Action::Kind::ReleaseHotkey, hk, std::nullopt});
        }
        actions.push_back(
            Action{Action::Kind::EmitStatus, std::nullopt, MakeStatus()});
        return actions;
      }
    }
    return {};
  }

  std::vector<Action> OnScreenLocked() {
    const bool wasLocked = locked_;
    locked_ = true;
    if (phase_ != Phase::Muted)
      return ForceClose(StopReason::ScreenLocked);
    if (wasLocked)
      return {};
    return {Action{Action::Kind::EmitStatus, std::nullopt,
                   MakeStatus(StopReason::ScreenLocked)}};
  }

  std::vector<Action> OnScreenUnlocked() {
    if (!locked_)
      return {};
    locked_ = false;
    // Fail-closed: unlocking never auto-reopens the mic gate.
    return {Action{Action::Kind::EmitStatus, std::nullopt, MakeStatus()}};
  }

  std::vector<Action> OnTransportLost() {
    if (phase_ == Phase::Muted)
      return {};
    return ForceClose(StopReason::Disconnected);
  }

  std::vector<Action> OnHostMuted() {
    if (phase_ == Phase::Muted)
      return {};
    return ForceClose(StopReason::HostMuted);
  }

  std::vector<Action> OnInputUnavailable() {
    const bool hadSupport = supportsHotkey_;
    supportsHotkey_ = false;
    if (activeHotkey_.has_value() || hotkeyHeld_) {
      return ForceClose(StopReason::InputUnavailable);
    }
    if (!hadSupport)
      return {};
    return {Action{Action::Kind::EmitStatus, std::nullopt, MakeStatus()}};
  }

  std::vector<Action> OnDriverIOError() {
    driverState_ = DriverState::Unavailable;
    if (phase_ != Phase::Muted)
      return ForceClose(StopReason::DriverIOError);
    return {Action{Action::Kind::EmitStatus, std::nullopt,
                   MakeStatus(StopReason::DriverIOError)}};
  }

  std::vector<Action>
  UpdateEnvironment(std::optional<DriverState> newDriverState,
                    std::optional<bool> newConsumersActive,
                    std::optional<bool> newSupportsHotkey) {
    bool changed = false;
    std::optional<DriverState> droppedTo;
    bool hotkeyDropped = false;

    if (newConsumersActive.has_value() &&
        *newConsumersActive != consumersActive_) {
      consumersActive_ = *newConsumersActive;
      changed = true;
    }
    if (newSupportsHotkey.has_value() &&
        *newSupportsHotkey != supportsHotkey_) {
      supportsHotkey_ = *newSupportsHotkey;
      changed = true;
      if (!supportsHotkey_ && (activeHotkey_.has_value() || hotkeyHeld_)) {
        hotkeyDropped = true;
      }
    }
    if (newDriverState.has_value() && *newDriverState != driverState_) {
      driverState_ = *newDriverState;
      changed = true;
      if (driverState_ != DriverState::Ready && phase_ != Phase::Muted) {
        droppedTo = driverState_;
      }
    }
    if (droppedTo.has_value()) {
      return ForceClose(*droppedTo == DriverState::NotInstalled
                            ? StopReason::DriverNotInstalled
                            : StopReason::DriverIOError);
    }
    if (hotkeyDropped)
      return ForceClose(StopReason::InputUnavailable);
    if (!changed)
      return {};
    return {Action{Action::Kind::EmitStatus, std::nullopt, MakeStatus()}};
  }

  std::vector<Action> UpdateDefaultInputHints(const DefaultInputHints &hints) {
    if (hints == defaultInput_)
      return {};
    defaultInput_ = hints;
    return {Action{Action::Kind::EmitStatus, std::nullopt, MakeStatus()}};
  }

private:
  std::optional<StopReason>
  OpenGateRejectionReason(const GateMessage &gate,
                          std::optional<uint64_t> currentInputEpoch) const {
    if (locked_)
      return StopReason::ScreenLocked;
    if (driverState_ != DriverState::Ready) {
      return driverState_ == DriverState::NotInstalled
                 ? StopReason::DriverNotInstalled
                 : StopReason::DriverIOError;
    }
    if (gate.hotkey.has_value()) {
      if (gate.hotkey->IsDangerousOrUnsupportedOnWindows()) {
        return StopReason::HotkeyForbidden;
      }
      if (!supportsHotkey_)
        return StopReason::InputUnavailable;
      if (currentInputEpoch.has_value() &&
          gate.inputEpoch != currentInputEpoch) {
        return StopReason::InputUnavailable;
      }
    }
    return std::nullopt;
  }

  std::vector<Action> HandleOpenGate(const GateMessage &gate,
                                     std::optional<uint64_t> currentInputEpoch,
                                     double nowSec) {
    if (const auto reason = OpenGateRejectionReason(gate, currentInputEpoch)) {
      return RejectOrClose(*reason);
    }

    // Idempotent refresh if same takeId is already arming or streaming.
    if ((phase_ == Phase::ArmingHotkey || phase_ == Phase::Streaming) &&
        takeId_ == gate.takeId) {
      lastKeepaliveAt_ = nowSec;
      return {};
    }

    std::vector<Action> actions;
    if (phase_ != Phase::Muted) {
      auto prev = CleanupPreviousTake();
      actions.insert(actions.end(), prev.begin(), prev.end());
    }

    takeId_ = gate.takeId;
    mode_ = gate.mode;
    lastKeepaliveAt_ = nowSec;

    if (gate.hotkey.has_value()) {
      activeHotkey_ = *gate.hotkey;
      hotkeyHeld_ = (gate.hotkey->mode == HotkeyMode::Hold);
      actions.push_back(
          Action{Action::Kind::PressHotkey, gate.hotkey, std::nullopt});
      if (gate.hotkey->preDelayMs > 0) {
        phase_ = Phase::ArmingHotkey;
        deadlineAt_ =
            nowSec + static_cast<double>(gate.hotkey->preDelayMs) / 1000.0;
        return actions;
      }
      phase_ = Phase::Streaming;
      actions.push_back(
          Action{Action::Kind::OpenAudioGate, std::nullopt, std::nullopt});
      actions.push_back(
          Action{Action::Kind::EmitStatus, std::nullopt, MakeStatus()});
      return actions;
    }

    phase_ = Phase::Streaming;
    actions.push_back(
        Action{Action::Kind::OpenAudioGate, std::nullopt, std::nullopt});
    actions.push_back(
        Action{Action::Kind::EmitStatus, std::nullopt, MakeStatus()});
    return actions;
  }

  std::vector<Action> HandleCloseGate(const GateMessage &gate, double nowSec) {
    if (phase_ == Phase::Muted || phase_ == Phase::DrainingTail)
      return {};
    if (takeId_ != gate.takeId)
      return {};

    if (phase_ == Phase::ArmingHotkey) {
      const auto hk = activeHotkey_;
      phase_ = Phase::Muted;
      takeId_.clear();
      hotkeyHeld_ = false;
      activeHotkey_.reset();
      std::vector<Action> actions = {
          Action{Action::Kind::FlushSilence, std::nullopt, std::nullopt}};
      if (hk.has_value())
        actions.push_back(
            Action{Action::Kind::ReleaseHotkey, hk, std::nullopt});
      actions.push_back(
          Action{Action::Kind::EmitStatus, std::nullopt, MakeStatus()});
      return actions;
    }

    // Streaming
    if (activeHotkey_.has_value() && activeHotkey_->postDelayMs > 0) {
      phase_ = Phase::DrainingTail;
      deadlineAt_ =
          nowSec + static_cast<double>(activeHotkey_->postDelayMs) / 1000.0;
      return {
          Action{Action::Kind::CloseAudioGate, std::nullopt, std::nullopt},
          Action{Action::Kind::FlushSilence, std::nullopt, std::nullopt},
      };
    }

    const auto hk = activeHotkey_;
    phase_ = Phase::Muted;
    takeId_.clear();
    hotkeyHeld_ = false;
    activeHotkey_.reset();
    std::vector<Action> actions = {
        Action{Action::Kind::CloseAudioGate, std::nullopt, std::nullopt},
        Action{Action::Kind::FlushSilence, std::nullopt, std::nullopt},
    };
    if (hk.has_value())
      actions.push_back(Action{Action::Kind::ReleaseHotkey, hk, std::nullopt});
    actions.push_back(
        Action{Action::Kind::EmitStatus, std::nullopt, MakeStatus()});
    return actions;
  }

  std::vector<Action> RejectOrClose(StopReason reason) {
    if (phase_ != Phase::Muted)
      return ForceClose(reason);
    return {Action{Action::Kind::EmitStatus, std::nullopt, MakeStatus(reason)}};
  }

  std::vector<Action> ForceClose(StopReason reason) {
    auto actions = CleanupPreviousTake();
    actions.push_back(
        Action{Action::Kind::EmitStatus, std::nullopt, MakeStatus(reason)});
    return actions;
  }

  std::vector<Action> CleanupPreviousTake() {
    if (phase_ == Phase::Muted)
      return {};
    const bool wasStreaming = (phase_ == Phase::Streaming);
    const auto hk = activeHotkey_;
    phase_ = Phase::Muted;
    takeId_.clear();
    hotkeyHeld_ = false;
    activeHotkey_.reset();
    std::vector<Action> actions;
    if (wasStreaming)
      actions.push_back(
          Action{Action::Kind::CloseAudioGate, std::nullopt, std::nullopt});
    actions.push_back(
        Action{Action::Kind::FlushSilence, std::nullopt, std::nullopt});
    if (hk.has_value())
      actions.push_back(Action{Action::Kind::ReleaseHotkey, hk, std::nullopt});
    return actions;
  }

  Phase phase_ = Phase::Muted;
  DriverState driverState_ = DriverState::NotInstalled;
  bool locked_ = false;
  bool consumersActive_ = false;
  bool supportsHotkey_ = false;
  bool hotkeyHeld_ = false;
  double keepaliveTimeoutSec_ = kKeepaliveTimeoutSeconds;
  std::string takeId_;
  GateMode mode_ = GateMode::Ptt;
  std::optional<HotkeySpec> activeHotkey_;
  double lastKeepaliveAt_ = 0.0;
  double deadlineAt_ = 0.0;
  DefaultInputHints defaultInput_{};
};

// Portable backup/restore decision logic for 3-role Windows default capture
// device switching (never clobbers if the user manually picked a 3rd mic).
struct DefaultInputRoleIds {
  std::string consoleId;
  std::string multimediaId;
  std::string communicationsId;
};

struct DefaultInputBackupRecord {
  int version = 1;
  DefaultInputRoleIds previousRoles;
  std::string previousDefaultInputName;
  int64_t switchedAtMs = 0;
  std::string sessionId;
  uint32_t hostPid = 0;
  uint64_t hostCreateTime100ns = 0;

  nlohmann::json ToJson() const {
    return {
        {"version", version},
        {"previousRoles",
         {
             {"console", previousRoles.consoleId},
             {"multimedia", previousRoles.multimediaId},
             {"communications", previousRoles.communicationsId},
         }},
        {"previousDefaultInputName", previousDefaultInputName},
        {"switchedAt", switchedAtMs},
        {"sessionId", sessionId},
        {"hostPid", hostPid},
        {"hostCreateTime100ns", hostCreateTime100ns},
    };
  }

  static std::optional<DefaultInputBackupRecord>
  FromJson(const nlohmann::json &j) {
    if (!j.is_object() || j.value("version", 0) != 1 ||
        !j.contains("previousRoles") || !j["previousRoles"].is_object()) {
      return std::nullopt;
    }
    const auto &roles = j["previousRoles"];
    if (!roles.contains("console") || !roles["console"].is_string() ||
        !roles.contains("multimedia") || !roles["multimedia"].is_string() ||
        !roles.contains("communications") ||
        !roles["communications"].is_string()) {
      return std::nullopt;
    }
    DefaultInputBackupRecord rec;
    rec.version = 1;
    rec.previousRoles.consoleId = roles["console"].get<std::string>();
    rec.previousRoles.multimediaId = roles["multimedia"].get<std::string>();
    rec.previousRoles.communicationsId =
        roles["communications"].get<std::string>();
    rec.previousDefaultInputName = j.value("previousDefaultInputName", "");
    rec.switchedAtMs = j.value("switchedAt", int64_t{0});
    rec.sessionId = j.value("sessionId", "");
    rec.hostPid = j.value("hostPid", uint32_t{0});
    rec.hostCreateTime100ns = j.value("hostCreateTime100ns", uint64_t{0});
    return rec;
  }
};

struct RestorePlan {
  std::optional<std::string> restoreConsoleId;
  std::optional<std::string> restoreMultimediaId;
  std::optional<std::string> restoreCommunicationsId;
};

// Restore a role ONLY if its current default endpoint is still `nextingMicId`
// AND the saved prior ID is non-empty and not `nextingMicId`.
inline RestorePlan
PlanNonClobberRestore(const DefaultInputBackupRecord &backup,
                      const DefaultInputRoleIds &currentRoles,
                      std::string_view nextingMicId) {
  RestorePlan plan;
  const auto pick =
      [nextingMicId](const std::string &currentId,
                     const std::string &prevId) -> std::optional<std::string> {
    if (nextingMicId.empty() || prevId.empty() || prevId == nextingMicId)
      return std::nullopt;
    if (currentId == nextingMicId)
      return prevId;
    return std::nullopt;
  };
  plan.restoreConsoleId =
      pick(currentRoles.consoleId, backup.previousRoles.consoleId);
  plan.restoreMultimediaId =
      pick(currentRoles.multimediaId, backup.previousRoles.multimediaId);
  plan.restoreCommunicationsId = pick(currentRoles.communicationsId,
                                      backup.previousRoles.communicationsId);
  return plan;
}

// Unified P1 per-take default-input switch & 180 ms grace auto-restore policy.
// Pure C++17 state machine (zero Win32 dependencies) so all 8 P1 scenarios are
// exhaustively unit-tested alongside GatePolicy.
class PerTakeSwitchPolicy {
public:
  enum class SwitchAction {
    None,
    SwitchToNexting,
    RestoreOriginal,
    DropOwnershipOnly,
  };

  explicit PerTakeSwitchPolicy(
      bool autoSwitchEnabled = true,
      double tailRestoreGraceSec = kTailRestoreGraceSec)
      : autoSwitchEnabled_(autoSwitchEnabled),
        tailRestoreGraceSec_(tailRestoreGraceSec) {}

  void SetAutoSwitchEnabled(bool enabled) { autoSwitchEnabled_ = enabled; }

  bool AutoSwitchEnabled() const { return autoSwitchEnabled_; }
  bool OwnedByAutoSwitch() const { return ownedByAutoSwitch_; }
  bool ManualOverridePinned() const { return manualOverridePinned_; }
  bool IsTemporarilyOwned() const {
    return ownedByAutoSwitch_ || manualOverridePinned_;
  }
  bool IsGracePending() const { return graceDeadlineSec_.has_value(); }

  // Called on every accepted open gate (PTT or Latch). Cancels any pending
  // 180 ms tail-restore grace and unconditionally requests a switch to Nexting
  // Mic whenever auto-switch is enabled, the driver is ready, and Nexting Mic
  // is not already selected.
  SwitchAction OnTakeAccepted(bool driverReady, bool defaultInputIsNextingMic) {
    graceDeadlineSec_.reset();
    if (manualOverridePinned_) {
      if (!defaultInputIsNextingMic) {
        manualOverridePinned_ = false;
      } else {
        return SwitchAction::None;
      }
    }
    if (ownedByAutoSwitch_) {
      if (defaultInputIsNextingMic) {
        return SwitchAction::None;
      }
      ownedByAutoSwitch_ = false;
    }
    if (!autoSwitchEnabled_ || !driverReady || defaultInputIsNextingMic) {
      return SwitchAction::None;
    }
    return SwitchAction::SwitchToNexting;
  }

  void ConfirmAutoSwitchResult(bool succeeded) {
    if (succeeded) {
      ownedByAutoSwitch_ = true;
      graceDeadlineSec_.reset();
    } else {
      ownedByAutoSwitch_ = false;
    }
  }

  // Called once a normal speak take finishes postDelay + hotkey release and
  // GatePolicy returns to Muted without a fail-closed stop reason.
  void OnNormalSpeakEnded(double nowSec) {
    if (manualOverridePinned_ || !ownedByAutoSwitch_)
      return;
    graceDeadlineSec_ = nowSec + tailRestoreGraceSec_;
  }

  // Immediate 0 ms restore on fail-closed events (`host_muted`,
  // `screen_locked`, `keepalive_timeout`, `transport_lost`, `driver_io_error`,
  // driver not ready). `includeManualPin = true` is used on session disconnect
  // / quit.
  SwitchAction OnImmediateFailClosed(bool includeManualPin) {
    graceDeadlineSec_.reset();
    if (includeManualPin) {
      if (!ownedByAutoSwitch_ && !manualOverridePinned_)
        return SwitchAction::None;
      ownedByAutoSwitch_ = false;
      manualOverridePinned_ = false;
      return SwitchAction::RestoreOriginal;
    }
    if (!ownedByAutoSwitch_)
      return SwitchAction::None;
    ownedByAutoSwitch_ = false;
    return SwitchAction::RestoreOriginal;
  }

  SwitchAction Tick(double nowSec) {
    if (!graceDeadlineSec_.has_value())
      return SwitchAction::None;
    if (nowSec < *graceDeadlineSec_)
      return SwitchAction::None;
    graceDeadlineSec_.reset();
    if (manualOverridePinned_ || !ownedByAutoSwitch_)
      return SwitchAction::None;
    ownedByAutoSwitch_ = false;
    return SwitchAction::RestoreOriginal;
  }

  // Manual "Use Nexting Mic now" override: cancels any grace, promotes active
  // auto-switch ownership without redundant COM re-switch, or requests a switch
  // if Nexting Mic is not currently selected.
  SwitchAction OnManualSwitchRequested(bool defaultInputIsNextingMic) {
    graceDeadlineSec_.reset();
    if (ownedByAutoSwitch_ && defaultInputIsNextingMic) {
      ownedByAutoSwitch_ = false;
      manualOverridePinned_ = true;
      return SwitchAction::None;
    }
    if (manualOverridePinned_ && defaultInputIsNextingMic) {
      return SwitchAction::None;
    }
    ownedByAutoSwitch_ = false;
    manualOverridePinned_ = false;
    if (defaultInputIsNextingMic) {
      return SwitchAction::None;
    }
    return SwitchAction::SwitchToNexting;
  }

  void ConfirmManualSwitchResult(bool succeeded) {
    graceDeadlineSec_.reset();
    ownedByAutoSwitch_ = false;
    manualOverridePinned_ = succeeded;
  }

  // Manual "Restore original mic" clears both auto-switch and manual pin and
  // restores immediately at 0 ms.
  SwitchAction OnManualRestoreRequested() {
    graceDeadlineSec_.reset();
    if (!ownedByAutoSwitch_ && !manualOverridePinned_)
      return SwitchAction::None;
    ownedByAutoSwitch_ = false;
    manualOverridePinned_ = false;
    return SwitchAction::RestoreOriginal;
  }

  // 3rd-mic non-clobber: if the OS default input moved away from Nexting Mic
  // while we owned it (mid-take, mid-grace, or manual pin), drop ownership and
  // delete the backup without overwriting the user's new device.
  SwitchAction OnObservedSystemDefault(bool defaultInputIsNextingMic) {
    if (defaultInputIsNextingMic)
      return SwitchAction::None;
    if (!ownedByAutoSwitch_ && !manualOverridePinned_)
      return SwitchAction::None;
    graceDeadlineSec_.reset();
    ownedByAutoSwitch_ = false;
    manualOverridePinned_ = false;
    return SwitchAction::DropOwnershipOnly;
  }

private:
  bool autoSwitchEnabled_ = true;
  double tailRestoreGraceSec_ = kTailRestoreGraceSec;
  bool ownedByAutoSwitch_ = false;
  bool manualOverridePinned_ = false;
  std::optional<double> graceDeadlineSec_;
};

} // namespace nexting::virtual_mic
