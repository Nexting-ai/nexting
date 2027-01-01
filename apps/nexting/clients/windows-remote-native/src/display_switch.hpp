#pragma once
#include <cstddef>
#include <cstdint>
#include <map>
#include <optional>
#include <random>
#include <set>
#include <stdexcept>
#include <string>
#include <string_view>
#include "json.hpp"

// Pure C++17 display-switch wire parsing and state machine for Windows native host.
// Mirrors Mac HostSessionCoordinator + HostFirstFrameWaiter display switching.
namespace nexting::display_switch {

constexpr uint64_t kMaximumEpoch = 9007199254740991ULL;
constexpr int64_t kFirstFrameTimeoutMs = 6000;
constexpr int64_t kMarkerLifetimeMs = 45000;
constexpr size_t kMaxWireBytes = 65536;

enum class MessageKind {
  None,
  DisplaySelect,
  DisplayPresented,
  Invalid,
};

struct ControlMessage {
  MessageKind kind = MessageKind::None;
  uint64_t sequence = 0;
  uint64_t epoch = 0;
  std::optional<std::string> generation;
  std::string displayId;
  uint32_t frameMarkerToken = 0;
};

inline ControlMessage ParseControlMessage(std::string_view wire) noexcept {
  const auto invalid = []() noexcept {
    ControlMessage msg;
    msg.kind = MessageKind::Invalid;
    return msg;
  };
  if (wire.empty() || wire.size() > kMaxWireBytes) return {};
  if (wire.find("display.select") == std::string_view::npos &&
      wire.find("display.presented") == std::string_view::npos) {
    return {};
  }
  try {
    std::map<int, std::set<std::string>> fields;
    const auto callback = [&fields](int depth, nlohmann::json::parse_event_t type, nlohmann::json& value) {
      if (depth > 12) throw std::invalid_argument("depth");
      if (type == nlohmann::json::parse_event_t::object_start) fields[depth + 1].clear();
      if (type == nlohmann::json::parse_event_t::key &&
          !fields[depth].insert(value.get<std::string>()).second) {
        throw std::invalid_argument("duplicate");
      }
      return true;
    };
    const auto j = nlohmann::json::parse(wire.begin(), wire.end(), callback);
    if (!j.is_object() || !j.contains("kind") || !j.at("kind").is_string()) return {};
    const auto kind = j.at("kind").get<std::string>();
    if (kind != "display.select" && kind != "display.presented") return {};

    const auto exists = [&j](const char* key) { return j.contains(key) && !j.at(key).is_null(); };
    const auto uintValue = [](const nlohmann::json& v, uint64_t maximum) {
      if (!v.is_number_unsigned() && !(v.is_number_integer() && v.get<int64_t>() >= 0)) {
        throw std::invalid_argument("uint");
      }
      const auto value = v.get<uint64_t>();
      if (value > maximum) throw std::invalid_argument("range");
      return value;
    };

    ControlMessage out;
    out.sequence = uintValue(j.at("sequence"), UINT64_MAX);
    if (!exists("inputEpoch")) return invalid();
    out.epoch = uintValue(j.at("inputEpoch"), kMaximumEpoch);

    if (exists("generation")) {
      if (!j.at("generation").is_string()) return invalid();
      auto gen = j.at("generation").get<std::string>();
      if (gen.empty() || gen.size() > 64 || gen.find('\0') != std::string::npos) {
        return invalid();
      }
      out.generation = std::move(gen);
    }

    if (exists("modifiers")) {
      const auto& modifiers = j.at("modifiers");
      (void)uintValue(modifiers.is_object() ? modifiers.at("rawValue") : modifiers, 65535);
    }
    for (const char* key : {"pressedKeys", "pressedButtons"}) {
      if (!exists(key)) continue;
      const auto& list = j.at(key);
      const size_t limit = std::string_view(key) == "pressedKeys" ? 32u : 8u;
      if (!list.is_array() || list.size() > limit) return invalid();
      for (const auto& item : list) {
        if (!item.is_string()) return invalid();
      }
    }

    if (kind == "display.select") {
      if (!exists("displayId") || !j.at("displayId").is_string()) return invalid();
      auto id = j.at("displayId").get<std::string>();
      if (id.empty() || id.size() > 256 || id.find('\0') != std::string::npos) {
        return invalid();
      }
      out.kind = MessageKind::DisplaySelect;
      out.displayId = std::move(id);
      return out;
    }

    if (!exists("frameMarkerToken")) return invalid();
    out.kind = MessageKind::DisplayPresented;
    out.frameMarkerToken = static_cast<uint32_t>(uintValue(j.at("frameMarkerToken"), UINT32_MAX));
    return out;
  } catch (const std::exception&) {
    return invalid();
  }
}

class Controller final {
 public:
  enum class Phase {
    Idle,
    WaitingFirstFrame,
    AwaitingPresented,
  };
  enum class TickAction {
    None,
    FirstFrameTimedOut,
    MarkerExpired,
  };

  Controller() {
    std::random_device rd;
    rng_.seed(rd());
  }
  explicit Controller(uint32_t seed) : rng_(seed) {}

  uint32_t BeginSwitch(std::string targetDisplayId, std::string previousDisplayId, int64_t nowMs) {
    phase_ = Phase::WaitingFirstFrame;
    targetDisplayId_ = std::move(targetDisplayId);
    previousDisplayId_ = std::move(previousDisplayId);
    activeToken_ = NextToken();
    firstFrameDeadlineMs_ = nowMs + kFirstFrameTimeoutMs;
    markerExpiryMs_ = 0;
    return activeToken_;
  }

  bool OnFirstMarkedFramePushed(uint32_t token, int64_t nowMs) noexcept {
    if (phase_ != Phase::WaitingFirstFrame || token == 0u || token != activeToken_) {
      return false;
    }
    phase_ = Phase::AwaitingPresented;
    firstFrameDeadlineMs_ = 0;
    markerExpiryMs_ = nowMs + kMarkerLifetimeMs;
    return true;
  }

  bool OnDisplayPresented(uint32_t token) noexcept {
    if (phase_ != Phase::AwaitingPresented || token == 0u || token != activeToken_) {
      return false;
    }
    Reset();
    return true;
  }

  TickAction Tick(int64_t nowMs) noexcept {
    if (phase_ == Phase::WaitingFirstFrame && nowMs >= firstFrameDeadlineMs_) {
      phase_ = Phase::Idle;
      activeToken_ = 0;
      firstFrameDeadlineMs_ = 0;
      markerExpiryMs_ = 0;
      targetDisplayId_.clear();
      return TickAction::FirstFrameTimedOut;
    }
    if (phase_ == Phase::AwaitingPresented && nowMs >= markerExpiryMs_) {
      Reset();
      return TickAction::MarkerExpired;
    }
    return TickAction::None;
  }

  void Reset() noexcept {
    phase_ = Phase::Idle;
    activeToken_ = 0;
    firstFrameDeadlineMs_ = 0;
    markerExpiryMs_ = 0;
    targetDisplayId_.clear();
    previousDisplayId_.clear();
  }

  Phase State() const noexcept { return phase_; }
  bool IsSwitchingFirstFrame() const noexcept { return phase_ == Phase::WaitingFirstFrame; }
  bool IsMarkerActive() const noexcept { return phase_ != Phase::Idle && activeToken_ != 0u; }
  std::optional<uint32_t> ActiveMarkerToken() const noexcept {
    return IsMarkerActive() ? std::optional<uint32_t>(activeToken_) : std::nullopt;
  }
  const std::string& TargetDisplayId() const noexcept { return targetDisplayId_; }
  const std::string& PreviousDisplayId() const noexcept { return previousDisplayId_; }

 private:
  uint32_t NextToken() noexcept {
    uint32_t token = 0;
    do {
      token = static_cast<uint32_t>(rng_());
    } while (token == 0u || token == lastToken_);
    lastToken_ = token;
    return token;
  }

  std::mt19937 rng_;
  Phase phase_ = Phase::Idle;
  uint32_t activeToken_ = 0;
  uint32_t lastToken_ = 0;
  int64_t firstFrameDeadlineMs_ = 0;
  int64_t markerExpiryMs_ = 0;
  std::string targetDisplayId_;
  std::string previousDisplayId_;
};

}  // namespace nexting::display_switch
