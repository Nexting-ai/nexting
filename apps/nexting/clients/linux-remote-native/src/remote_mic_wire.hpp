#pragma once

#include <nlohmann/json.hpp>

#include <algorithm>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace nexting::remote_mic {

inline constexpr char kChannelLabel[] = "remote-mic";
inline constexpr char kDeviceName[] = "Nexting Mic";
inline constexpr char kPublicNodeName[] = "nexting-mic";
inline constexpr int kSampleRate = 48000;
inline constexpr int kChannels = 1;
inline constexpr int kProtocolVersion = 1;

inline constexpr uint8_t kControlFrameTag = 0x01;
inline constexpr uint8_t kReservedAudioTag = 0x02;
inline constexpr size_t kMaxControlFrameBytes = 16 * 1024;

inline constexpr double kKeepaliveTimeoutSeconds = 3.0;
inline constexpr int kMaxPreDelayMs = 500;
inline constexpr int kMaxPostDelayMs = 800;
inline constexpr uint16_t kMaxKeyCode = 127;
inline constexpr uint16_t kAllowedModifiersMask = 0x3F;
inline constexpr size_t kMaxTakeIdBytes = 64;
inline constexpr uint64_t kMaxSafeInteger = 9007199254740991ULL;

// Modifier bitmask matching RemoteKeyModifiers / remote-mic-wire.ts
inline constexpr uint16_t kModShift = 1;
inline constexpr uint16_t kModControl = 2;
inline constexpr uint16_t kModOption = 4;
inline constexpr uint16_t kModCommand = 8;
inline constexpr uint16_t kModCapsLock = 16;
inline constexpr uint16_t kModFunction = 32;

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

inline const char* ToString(DriverState state) {
  switch (state) {
    case DriverState::Ready: return "ready";
    case DriverState::NotInstalled: return "not_installed";
    case DriverState::Unavailable: return "unavailable";
  }
  return "unavailable";
}

inline std::optional<DriverState> ParseDriverState(std::string_view s) {
  if (s == "ready") return DriverState::Ready;
  if (s == "not_installed") return DriverState::NotInstalled;
  if (s == "unavailable") return DriverState::Unavailable;
  return std::nullopt;
}

inline const char* ToString(GateState state) {
  return state == GateState::Streaming ? "streaming" : "muted";
}

inline std::optional<GateState> ParseGateState(std::string_view s) {
  if (s == "muted") return GateState::Muted;
  if (s == "streaming") return GateState::Streaming;
  return std::nullopt;
}

inline const char* ToString(GateMode mode) {
  return mode == GateMode::Latch ? "latch" : "ptt";
}

inline std::optional<GateMode> ParseGateMode(std::string_view s) {
  if (s == "ptt") return GateMode::Ptt;
  if (s == "latch") return GateMode::Latch;
  return std::nullopt;
}

inline const char* ToString(HotkeyMode mode) {
  return mode == HotkeyMode::Toggle ? "toggle" : "hold";
}

inline std::optional<HotkeyMode> ParseHotkeyMode(std::string_view s) {
  if (s == "hold") return HotkeyMode::Hold;
  if (s == "toggle") return HotkeyMode::Toggle;
  return std::nullopt;
}

inline const char* ToString(StopReason reason) {
  switch (reason) {
    case StopReason::KeepaliveTimeout: return "keepalive_timeout";
    case StopReason::ScreenLocked: return "screen_locked";
    case StopReason::DriverNotInstalled: return "driver_not_installed";
    case StopReason::DriverIOError: return "driver_io_error";
    case StopReason::InputUnavailable: return "input_unavailable";
    case StopReason::Disconnected: return "disconnected";
    case StopReason::HotkeyForbidden: return "hotkey_forbidden";
    case StopReason::HostMuted: return "host_muted";
  }
  return "disconnected";
}

inline std::optional<StopReason> ParseStopReason(std::string_view s) {
  if (s == "keepalive_timeout") return StopReason::KeepaliveTimeout;
  if (s == "screen_locked") return StopReason::ScreenLocked;
  if (s == "driver_not_installed") return StopReason::DriverNotInstalled;
  if (s == "driver_io_error") return StopReason::DriverIOError;
  if (s == "input_unavailable") return StopReason::InputUnavailable;
  if (s == "disconnected") return StopReason::Disconnected;
  if (s == "hotkey_forbidden") return StopReason::HotkeyForbidden;
  if (s == "host_muted") return StopReason::HostMuted;
  return std::nullopt;
}

struct DefaultInputHints {
  bool defaultInputIsNextingMic = false;
  bool defaultInputAutoSwitched = false;
  bool defaultInputBusy = false;

  bool operator==(const DefaultInputHints& o) const {
    return defaultInputIsNextingMic == o.defaultInputIsNextingMic &&
           defaultInputAutoSwitched == o.defaultInputAutoSwitched &&
           defaultInputBusy == o.defaultInputBusy;
  }
  bool operator!=(const DefaultInputHints& o) const { return !(*this == o); }
};

struct HotkeySpec {
  uint16_t keyCode = 0;
  uint16_t modifiers = 0;
  HotkeyMode mode = HotkeyMode::Hold;
  int preDelayMs = 0;
  int postDelayMs = 0;

  bool operator==(const HotkeySpec& o) const {
    return keyCode == o.keyCode && modifiers == o.modifiers && mode == o.mode &&
           preDelayMs == o.preDelayMs && postDelayMs == o.postDelayMs;
  }

  static int ClampPreDelay(int value) {
    return std::clamp(value, 0, kMaxPreDelayMs);
  }
  static int ClampPostDelay(int value) {
    return std::clamp(value, 0, kMaxPostDelayMs);
  }

  // Rejects destructive macOS + Linux system shortcuts:
  // - Cmd+Q (Carbon 12 + Command)
  // - Cmd+Opt+Esc (Carbon 53 + Command + Option)
  // - Alt+F4 (Carbon 118 + Option)
  // - Ctrl+Alt+Backspace / Delete (Carbon 51 / 117 + Control + Option)
  // - Super+L (Carbon 37 + Command)
  // - Ctrl+Alt+F1..F12 (VT switch on Linux)
  bool IsDangerous() const {
    if (keyCode == 12 && (modifiers & kModCommand) != 0) return true;
    if (keyCode == 53 && (modifiers & (kModCommand | kModOption)) == (kModCommand | kModOption)) {
      return true;
    }
    if (keyCode == 118 && (modifiers & kModOption) != 0) return true;
    if ((keyCode == 51 || keyCode == 117) &&
        (modifiers & (kModControl | kModOption)) == (kModControl | kModOption)) {
      return true;
    }
    if (keyCode == 37 && (modifiers & kModCommand) != 0) return true;
    if ((modifiers & (kModControl | kModOption)) == (kModControl | kModOption)) {
      switch (keyCode) {
        case 122: case 120: case 99: case 118: case 96: case 97:
        case 98: case 100: case 101: case 109: case 103: case 111:
          return true;
        default: break;
      }
    }
    return false;
  }
};

struct HelloMessage {
  std::string deviceName = kDeviceName;
  DriverState driverState = DriverState::Unavailable;
  int sampleRate = kSampleRate;
  int channels = kChannels;
  bool supportsHotkey = false;
  bool locked = false;
  bool consumersActive = false;
  std::optional<bool> defaultInputIsNextingMic;
  std::optional<bool> defaultInputAutoSwitched;
  std::optional<bool> defaultInputBusy;

  bool operator==(const HelloMessage& o) const {
    return deviceName == o.deviceName && driverState == o.driverState &&
           sampleRate == o.sampleRate && channels == o.channels &&
           supportsHotkey == o.supportsHotkey && locked == o.locked &&
           consumersActive == o.consumersActive &&
           defaultInputIsNextingMic == o.defaultInputIsNextingMic &&
           defaultInputAutoSwitched == o.defaultInputAutoSwitched &&
           defaultInputBusy == o.defaultInputBusy;
  }
};

struct StatusMessage {
  DriverState driverState = DriverState::Unavailable;
  GateState gateState = GateState::Muted;
  std::optional<std::string> activeTakeId;
  bool hotkeyHeld = false;
  bool locked = false;
  bool consumersActive = false;
  std::optional<StopReason> reason;
  std::optional<bool> defaultInputIsNextingMic;
  std::optional<bool> defaultInputAutoSwitched;
  std::optional<bool> defaultInputBusy;

  bool operator==(const StatusMessage& o) const {
    return driverState == o.driverState && gateState == o.gateState &&
           activeTakeId == o.activeTakeId && hotkeyHeld == o.hotkeyHeld &&
           locked == o.locked && consumersActive == o.consumersActive &&
           reason == o.reason &&
           defaultInputIsNextingMic == o.defaultInputIsNextingMic &&
           defaultInputAutoSwitched == o.defaultInputAutoSwitched &&
           defaultInputBusy == o.defaultInputBusy;
  }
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

struct DecodedFrame {
  enum class Kind { Invalid, Ignored, Hello, Status, Gate, Keepalive, Probe };
  Kind kind = Kind::Invalid;
  HelloMessage hello;
  StatusMessage status;
  GateMessage gate;
  KeepaliveMessage keepalive;
};

inline bool IsValidTakeId(std::string_view takeId) {
  return !takeId.empty() && takeId.size() <= kMaxTakeIdBytes &&
         takeId.find('\0') == std::string_view::npos;
}

inline bool IsValidDeviceName(std::string_view name) {
  return !name.empty() && name.size() <= 128 && name.find('\0') == std::string_view::npos;
}

inline std::optional<std::vector<uint8_t>> WrapControlJson(const nlohmann::json& payload) {
  const std::string body = payload.dump();
  if (body.size() + 1 > kMaxControlFrameBytes) return std::nullopt;
  std::vector<uint8_t> out;
  out.reserve(body.size() + 1);
  out.push_back(kControlFrameTag);
  out.insert(out.end(), body.begin(), body.end());
  return out;
}

inline std::optional<std::vector<uint8_t>> EncodeHello(const HelloMessage& msg) {
  if (!IsValidDeviceName(msg.deviceName) || msg.sampleRate <= 0 ||
      msg.channels < 1 || msg.channels > 2) {
    return std::nullopt;
  }
  nlohmann::json j = {
      {"type", "mic.hello"},
      {"v", kProtocolVersion},
      {"deviceName", msg.deviceName},
      {"driverState", ToString(msg.driverState)},
      {"sampleRate", msg.sampleRate},
      {"channels", msg.channels},
      {"supportsHotkey", msg.supportsHotkey},
      {"locked", msg.locked},
      {"consumersActive", msg.consumersActive},
  };
  if (msg.defaultInputIsNextingMic.has_value()) {
    j["defaultInputIsNextingMic"] = *msg.defaultInputIsNextingMic;
  }
  if (msg.defaultInputAutoSwitched.has_value()) {
    j["defaultInputAutoSwitched"] = *msg.defaultInputAutoSwitched;
  }
  if (msg.defaultInputBusy.has_value()) {
    j["defaultInputBusy"] = *msg.defaultInputBusy;
  }
  return WrapControlJson(j);
}

inline std::optional<std::vector<uint8_t>> EncodeStatus(const StatusMessage& msg) {
  if (msg.activeTakeId.has_value() && !IsValidTakeId(*msg.activeTakeId)) {
    return std::nullopt;
  }
  nlohmann::json j = {
      {"type", "mic.status"},
      {"v", kProtocolVersion},
      {"driverState", ToString(msg.driverState)},
      {"gateState", ToString(msg.gateState)},
      {"activeTakeId", msg.activeTakeId.has_value() ? nlohmann::json(*msg.activeTakeId) : nlohmann::json(nullptr)},
      {"hotkeyHeld", msg.hotkeyHeld},
      {"locked", msg.locked},
      {"consumersActive", msg.consumersActive},
      {"reason", msg.reason.has_value() ? nlohmann::json(ToString(*msg.reason)) : nlohmann::json(nullptr)},
  };
  if (msg.defaultInputIsNextingMic.has_value()) {
    j["defaultInputIsNextingMic"] = *msg.defaultInputIsNextingMic;
  }
  if (msg.defaultInputAutoSwitched.has_value()) {
    j["defaultInputAutoSwitched"] = *msg.defaultInputAutoSwitched;
  }
  if (msg.defaultInputBusy.has_value()) {
    j["defaultInputBusy"] = *msg.defaultInputBusy;
  }
  return WrapControlJson(j);
}

inline std::optional<std::vector<uint8_t>> EncodeGate(const GateMessage& msg) {
  if (!IsValidTakeId(msg.takeId)) return std::nullopt;
  if (msg.inputEpoch.has_value() && *msg.inputEpoch > kMaxSafeInteger) return std::nullopt;
  nlohmann::json j = {
      {"type", "mic.gate"},
      {"v", kProtocolVersion},
      {"takeId", msg.takeId},
      {"open", msg.open},
      {"mode", ToString(msg.mode)},
  };
  if (msg.inputEpoch.has_value()) j["inputEpoch"] = *msg.inputEpoch;
  if (msg.hotkey.has_value()) {
    const auto& hk = *msg.hotkey;
    if (hk.keyCode > kMaxKeyCode || (hk.modifiers & ~kAllowedModifiersMask) != 0) {
      return std::nullopt;
    }
    j["hotkey"] = {
        {"keyCode", static_cast<int>(hk.keyCode)},
        {"modifiers", static_cast<int>(hk.modifiers)},
        {"mode", ToString(hk.mode)},
        {"preDelayMs", HotkeySpec::ClampPreDelay(hk.preDelayMs)},
        {"postDelayMs", HotkeySpec::ClampPostDelay(hk.postDelayMs)},
    };
  }
  return WrapControlJson(j);
}

inline std::optional<std::vector<uint8_t>> EncodeKeepalive(const KeepaliveMessage& msg) {
  if (!IsValidTakeId(msg.takeId) || msg.seq > kMaxSafeInteger) return std::nullopt;
  nlohmann::json j = {
      {"type", "mic.keepalive"},
      {"v", kProtocolVersion},
      {"takeId", msg.takeId},
      {"seq", msg.seq},
  };
  return WrapControlJson(j);
}

inline std::optional<std::vector<uint8_t>> EncodeProbe() {
  return WrapControlJson(nlohmann::json{{"type", "mic.probe"}, {"v", kProtocolVersion}});
}

namespace detail {

inline bool ReadOptionalBool(const nlohmann::json& obj, const char* key, std::optional<bool>& out) {
  auto it = obj.find(key);
  if (it == obj.end() || it->is_null()) {
    out = std::nullopt;
    return true;
  }
  if (!it->is_boolean()) return false;
  out = it->get<bool>();
  return true;
}

inline bool ReadSafeUint64(const nlohmann::json& val, uint64_t& out) {
  if (val.is_number_unsigned()) {
    const auto u = val.get<uint64_t>();
    if (u > kMaxSafeInteger) return false;
    out = u;
    return true;
  }
  if (val.is_number_integer()) {
    const auto s = val.get<int64_t>();
    if (s < 0 || static_cast<uint64_t>(s) > kMaxSafeInteger) return false;
    out = static_cast<uint64_t>(s);
    return true;
  }
  return false;
}

}  // namespace detail

inline DecodedFrame DecodeFrame(const uint8_t* data, size_t size) {
  DecodedFrame res;
  if (!data || size == 0) return res;
  if (data[0] == kReservedAudioTag) {
    res.kind = DecodedFrame::Kind::Ignored;
    return res;
  }
  if (data[0] != kControlFrameTag || size > kMaxControlFrameBytes) {
    return res;
  }

  nlohmann::json j;
  try {
    j = nlohmann::json::parse(data + 1, data + size);
  } catch (...) {
    return res;
  }
  if (!j.is_object()) return res;

  auto typeIt = j.find("type");
  auto vIt = j.find("v");
  if (typeIt == j.end() || !typeIt->is_string() || vIt == j.end() || !vIt->is_number_integer()) {
    return res;
  }
  if (vIt->get<int64_t>() != kProtocolVersion) return res;
  const std::string type = typeIt->get<std::string>();
  if (type.empty() || type.size() > 64) return res;

  if (type == "mic.probe") {
    res.kind = DecodedFrame::Kind::Probe;
    return res;
  }

  if (type == "mic.keepalive") {
    auto tid = j.find("takeId");
    auto seqIt = j.find("seq");
    uint64_t seq = 0;
    if (tid == j.end() || !tid->is_string() || !IsValidTakeId(tid->get<std::string>()) ||
        seqIt == j.end() || !detail::ReadSafeUint64(*seqIt, seq)) {
      return res;
    }
    res.kind = DecodedFrame::Kind::Keepalive;
    res.keepalive = KeepaliveMessage{tid->get<std::string>(), seq};
    return res;
  }

  if (type == "mic.gate") {
    auto tid = j.find("takeId");
    auto openIt = j.find("open");
    auto modeIt = j.find("mode");
    if (tid == j.end() || !tid->is_string() || !IsValidTakeId(tid->get<std::string>()) ||
        openIt == j.end() || !openIt->is_boolean() ||
        modeIt == j.end() || !modeIt->is_string()) {
      return res;
    }
    const auto mode = ParseGateMode(modeIt->get<std::string>());
    if (!mode.has_value()) return res;

    GateMessage gate;
    gate.takeId = tid->get<std::string>();
    gate.open = openIt->get<bool>();
    gate.mode = *mode;

    if (auto ep = j.find("inputEpoch"); ep != j.end() && !ep->is_null()) {
      uint64_t epoch = 0;
      if (!detail::ReadSafeUint64(*ep, epoch)) return res;
      gate.inputEpoch = epoch;
    }
    if (auto hk = j.find("hotkey"); hk != j.end() && !hk->is_null()) {
      if (!hk->is_object()) return res;
      auto kc = hk->find("keyCode");
      auto mod = hk->find("modifiers");
      auto hm = hk->find("mode");
      auto pre = hk->find("preDelayMs");
      auto post = hk->find("postDelayMs");
      if (kc == hk->end() || !kc->is_number_integer() ||
          mod == hk->end() || !mod->is_number_integer() ||
          hm == hk->end() || !hm->is_string() ||
          pre == hk->end() || !pre->is_number_integer() ||
          post == hk->end() || !post->is_number_integer()) {
        return res;
      }
      const int64_t kcVal = kc->get<int64_t>();
      const int64_t modVal = mod->get<int64_t>();
      const auto hkMode = ParseHotkeyMode(hm->get<std::string>());
      if (kcVal < 0 || kcVal > kMaxKeyCode || modVal < 0 || modVal > kAllowedModifiersMask ||
          !hkMode.has_value()) {
        return res;
      }
      HotkeySpec spec;
      spec.keyCode = static_cast<uint16_t>(kcVal);
      spec.modifiers = static_cast<uint16_t>(modVal);
      spec.mode = *hkMode;
      spec.preDelayMs = HotkeySpec::ClampPreDelay(static_cast<int>(pre->get<int64_t>()));
      spec.postDelayMs = HotkeySpec::ClampPostDelay(static_cast<int>(post->get<int64_t>()));
      gate.hotkey = spec;
    }
    res.kind = DecodedFrame::Kind::Gate;
    res.gate = std::move(gate);
    return res;
  }

  if (type == "mic.hello") {
    auto dn = j.find("deviceName");
    auto ds = j.find("driverState");
    auto sr = j.find("sampleRate");
    auto ch = j.find("channels");
    auto sh = j.find("supportsHotkey");
    auto lk = j.find("locked");
    auto ca = j.find("consumersActive");
    if (dn == j.end() || !dn->is_string() || !IsValidDeviceName(dn->get<std::string>()) ||
        ds == j.end() || !ds->is_string() ||
        sr == j.end() || !sr->is_number_integer() ||
        ch == j.end() || !ch->is_number_integer() ||
        sh == j.end() || !sh->is_boolean() ||
        lk == j.end() || !lk->is_boolean() ||
        ca == j.end() || !ca->is_boolean()) {
      return res;
    }
    const auto drv = ParseDriverState(ds->get<std::string>());
    const int64_t rate = sr->get<int64_t>();
    const int64_t chans = ch->get<int64_t>();
    if (!drv.has_value() || rate < 8000 || rate > 192000 || chans < 1 || chans > 8) return res;
    HelloMessage h;
    h.deviceName = dn->get<std::string>();
    h.driverState = *drv;
    h.sampleRate = static_cast<int>(rate);
    h.channels = static_cast<int>(chans);
    h.supportsHotkey = sh->get<bool>();
    h.locked = lk->get<bool>();
    h.consumersActive = ca->get<bool>();
    if (!detail::ReadOptionalBool(j, "defaultInputIsNextingMic", h.defaultInputIsNextingMic) ||
        !detail::ReadOptionalBool(j, "defaultInputAutoSwitched", h.defaultInputAutoSwitched) ||
        !detail::ReadOptionalBool(j, "defaultInputBusy", h.defaultInputBusy)) {
      return res;
    }
    res.kind = DecodedFrame::Kind::Hello;
    res.hello = std::move(h);
    return res;
  }

  if (type == "mic.status") {
    auto ds = j.find("driverState");
    auto gs = j.find("gateState");
    auto hh = j.find("hotkeyHeld");
    auto lk = j.find("locked");
    auto ca = j.find("consumersActive");
    if (ds == j.end() || !ds->is_string() ||
        gs == j.end() || !gs->is_string() ||
        hh == j.end() || !hh->is_boolean() ||
        lk == j.end() || !lk->is_boolean() ||
        ca == j.end() || !ca->is_boolean()) {
      return res;
    }
    const auto drv = ParseDriverState(ds->get<std::string>());
    const auto gstate = ParseGateState(gs->get<std::string>());
    if (!drv.has_value() || !gstate.has_value()) return res;

    StatusMessage st;
    st.driverState = *drv;
    st.gateState = *gstate;
    st.hotkeyHeld = hh->get<bool>();
    st.locked = lk->get<bool>();
    st.consumersActive = ca->get<bool>();

    if (auto tid = j.find("activeTakeId"); tid != j.end() && !tid->is_null()) {
      if (!tid->is_string() || !IsValidTakeId(tid->get<std::string>())) return res;
      st.activeTakeId = tid->get<std::string>();
    }
    if (auto rs = j.find("reason"); rs != j.end() && !rs->is_null()) {
      if (!rs->is_string()) return res;
      st.reason = ParseStopReason(rs->get<std::string>());
    }
    if (!detail::ReadOptionalBool(j, "defaultInputIsNextingMic", st.defaultInputIsNextingMic) ||
        !detail::ReadOptionalBool(j, "defaultInputAutoSwitched", st.defaultInputAutoSwitched) ||
        !detail::ReadOptionalBool(j, "defaultInputBusy", st.defaultInputBusy)) {
      return res;
    }
    res.kind = DecodedFrame::Kind::Status;
    res.status = std::move(st);
    return res;
  }

  // Forward compatibility: unknown JSON message types are ignored, never fatal.
  res.kind = DecodedFrame::Kind::Ignored;
  return res;
}

}  // namespace nexting::remote_mic
