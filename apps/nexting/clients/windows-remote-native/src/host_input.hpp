#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <json.hpp>
#include "input.hpp"
#include <functional>
#include <memory>
#include <mutex>
#include <string>

namespace nexting::host_input {
using StatusSender = std::function<void(std::string)>;
struct HostInputConfig {
  input::Identity identity;
  std::uint64_t epoch;
  input::Display display;
  input::Rect desktop;
  input::Gate gate;
};

class HostInputAdapter final {
  HostInputConfig config_;
  input::Sink& sink_;
  StatusSender send_;
  std::unique_ptr<input::Session> session_;
  mutable std::mutex mutex_;
  bool controlOpen_ = false;
  bool motionOpen_ = false;
  bool ready_ = false;
  bool epochConsumed_ = false;
  bool terminal_ = false;
  std::string unavailableReason_;
  void unavailableLocked(const char* reason) noexcept {
    const bool changed = ready_ || unavailableReason_ != reason;
    ready_ = false;
    unavailableReason_ = reason;
    if (changed && send_) {
      try {
        send_(nlohmann::json{{"protocolVersion",{{"major",1},{"minor",0}}},{"type","controlUnavailable"},{"inputEpoch",config_.epoch},{"reason",reason}}.dump());
      } catch (...) { }
    }
  }
  void maybeStartLocked() noexcept {
    if (terminal_ || ready_ || !controlOpen_ || !motionOpen_) return;
    if (!session_ || !session_->begin(config_.epoch, config_.display, config_.desktop, config_.gate)) {
      unavailableLocked("input_gate");
      return;
    }
    ready_ = true;
    epochConsumed_ = true;
    unavailableReason_.clear();
    try {
      send_(nlohmann::json{{"protocolVersion",{{"major",1},{"minor",0}}},{"type","controlReady"},{"inputEpoch",config_.epoch}}.dump());
    } catch (...) { ready_ = false; if (session_) session_->invalidate(); }
  }
 public:
  HostInputAdapter(HostInputConfig config, input::Sink& sink, StatusSender sender)
      : config_(std::move(config)), sink_(sink), send_(std::move(sender)),
        session_(std::make_unique<input::Session>(config_.identity, sink_)) {}
  HostInputAdapter(const HostInputAdapter&) = delete;
  HostInputAdapter& operator=(const HostInputAdapter&) = delete;
  ~HostInputAdapter() { stop(); }
  void channelState(std::string_view label, bool open) noexcept {
    // Only control/motion carry remote input. Optional channels (clipboard,
    // wallpaper, file) may close routinely without tearing down input.
    if (label != "control" && label != "motion") return;
    std::lock_guard<std::mutex> lock(mutex_);
    if (terminal_) return;
    if (label == "control") controlOpen_ = open;
    if (label == "motion") motionOpen_ = open;
    if (!open && (ready_ || controlOpen_ || motionOpen_)) unavailableLocked("channel_closed");
    if (!open) {
      if (session_) session_->setGate(input::Gate{});
      return;
    }
    maybeStartLocked();
  }
  // The host derives readiness from its own scoped permission, live capture,
  // open channels and interactive desktop.  The controller's first presented
  // frame remains a local UI gate and is never forwarded as host proof.
  void setGate(input::Gate gate) noexcept {
    std::lock_guard<std::mutex> lock(mutex_);
    if (terminal_) return;
    config_.gate = gate;
    if (!gate.viewApproved || !gate.inputApproved || !gate.mediaReady ||
        !gate.interactiveDesktop) {
      unavailableLocked(!gate.mediaReady ? "capture_unavailable" :
                        !gate.interactiveDesktop ? "input_desktop_unavailable" : "input_gate");
      if (session_) session_->setGate(input::Gate{});
      return;
    }
    maybeStartLocked();
  }
  bool message(std::string_view label, std::string_view data, bool /* binary */) noexcept {
    std::lock_guard<std::mutex> lock(mutex_);
    // Swift sends input JSON in binary data-channel frames; other controllers
    // use text frames. Both must pass the same bounded JSON and session checks.
    if (terminal_ || !ready_ || data.empty() || data.size() > 65536) return false;
    if (label != "control" && label != "motion") return false;
    const auto parsed = input::parse(data);
    if (!parsed.event || (label == "motion") != parsed.event->motion()) return false;
    const auto result = session_->apply(data, config_.identity);
    if (!result.accepted && result.error == "injection_failed") unavailableLocked("injection_failed");
    return result.accepted;
  }
  // An ICE outage does not close the SCTP data channels, and they report no new
  // open after recovery; their own close events clear the channel state. Input
  // stays closed here and reopens only under a newer epoch (advanceEpoch).
  void peerLost() noexcept {
    std::lock_guard<std::mutex> lock(mutex_);
    unavailableLocked("peer_lost");
    if (session_) session_->invalidate();
    ready_ = false;
  }
  // Display topology changed (resolution, DPI, or monitor switch): invalidate
  // the current epoch, release any held keys/buttons, and store the fresh
  // physical/virtual-desktop geometry so the next advanced epoch maps cleanly.
  void updateTopology(input::Display display, input::Rect desktop) noexcept {
    std::lock_guard<std::mutex> lock(mutex_);
    if (terminal_) return;
    config_.display = std::move(display);
    config_.desktop = desktop;
    if (session_) session_->invalidate();
    unavailableLocked("capture_unavailable");
  }
  bool acceptsControl(std::uint64_t epoch, const std::optional<std::string>& generation) const noexcept {
    std::lock_guard<std::mutex> lock(mutex_);
    if (terminal_ || !ready_ || !controlOpen_) return false;
    if (epoch != config_.epoch) return false;
    if (generation && *generation != config_.identity.generation) return false;
    return true;
  }
  bool releaseHeld() noexcept {
    std::lock_guard<std::mutex> lock(mutex_);
    if (terminal_ || !ready_ || !session_) return false;
    return session_->releaseHeldInputs();
  }
  // Ordered controller-initiated display switch: keep the current inputEpoch
  // intact, release held inputs, and rebind coordinate mapping to the target
  // monitor without emitting controlUnavailable.
  bool switchDisplay(input::Display display, input::Rect desktop) noexcept {
    std::lock_guard<std::mutex> lock(mutex_);
    if (terminal_) return false;
    config_.display = display;
    config_.desktop = desktop;
    if (!ready_ || !session_) return false;
    if (session_->rebindDisplay(std::move(display), desktop)) return true;
    session_->invalidate();
    unavailableLocked("capture_unavailable");
    return false;
  }
  // Mac host parity: after a transport outage input reopens only under a newer
  // epoch, so queued input and readiness from before the outage cannot reopen it.
  bool advanceEpoch(std::uint64_t epoch) noexcept {
    std::lock_guard<std::mutex> lock(mutex_);
    if (terminal_ || epoch <= config_.epoch || epoch > input::maximumEpoch) return false;
    config_.epoch = epoch;
    if (session_) session_->invalidate();
    ready_ = false;
    epochConsumed_ = false;
    unavailableReason_.clear();
    maybeStartLocked();
    return true;
  }
  void stop() noexcept {
    std::lock_guard<std::mutex> lock(mutex_);
    if (terminal_) return;
    terminal_ = true; ready_ = false; controlOpen_ = false; motionOpen_ = false;
    if (session_) session_->stop();
  }
  bool ready() const noexcept { std::lock_guard<std::mutex> lock(mutex_); return ready_; }
  bool epochConsumed() const noexcept { std::lock_guard<std::mutex> lock(mutex_); return epochConsumed_; }
};
}
