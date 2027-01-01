#pragma once

#include "remote_mic_wire.hpp"

#include <optional>
#include <string>
#include <vector>

namespace nexting::remote_mic {

// Pure value-type state machine governing the host virtual microphone gate,
// keepalive timeout, screen-lock fail-closed behavior, and optional hotkey choreography.
// Exact behavioral mirror of `RemoteMicGatePolicy.swift`.
class RemoteMicGatePolicy {
 public:
  enum class PhaseKind { Muted, ArmingHotkey, Streaming, DrainingTail };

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

  explicit RemoteMicGatePolicy(DriverState driverState = DriverState::Unavailable,
                               bool locked = false,
                               bool consumersActive = false,
                               bool supportsHotkey = false,
                               std::optional<DefaultInputHints> hints = std::nullopt,
                               double keepaliveTimeoutSec = kKeepaliveTimeoutSeconds)
      : driverState_(driverState),
        locked_(locked),
        consumersActive_(consumersActive),
        supportsHotkey_(supportsHotkey),
        defaultInputHints_(hints),
        keepaliveTimeoutSec_(keepaliveTimeoutSec) {}

  PhaseKind phase() const { return phase_; }
  DriverState driverState() const { return driverState_; }
  bool locked() const { return locked_; }
  bool consumersActive() const { return consumersActive_; }
  bool supportsHotkey() const { return supportsHotkey_; }
  bool hotkeyHeld() const { return hotkeyHeld_; }
  const std::optional<DefaultInputHints>& defaultInputHints() const { return defaultInputHints_; }

  bool isAudioGateOpen() const { return phase_ == PhaseKind::Streaming; }

  GateState gateState() const {
    return phase_ == PhaseKind::Muted ? GateState::Muted : GateState::Streaming;
  }

  std::optional<std::string> activeTakeId() const {
    return phase_ == PhaseKind::Muted ? std::nullopt : std::optional<std::string>(takeId_);
  }

  HelloMessage makeHello() const {
    HelloMessage h;
    h.deviceName = kDeviceName;
    h.driverState = driverState_;
    h.sampleRate = kSampleRate;
    h.channels = kChannels;
    h.supportsHotkey = supportsHotkey_;
    h.locked = locked_;
    h.consumersActive = consumersActive_;
    if (defaultInputHints_.has_value()) {
      h.defaultInputIsNextingMic = defaultInputHints_->defaultInputIsNextingMic;
      h.defaultInputAutoSwitched = defaultInputHints_->defaultInputAutoSwitched;
      h.defaultInputBusy = defaultInputHints_->defaultInputBusy;
    }
    return h;
  }

  StatusMessage makeStatus(std::optional<StopReason> reason = std::nullopt) const {
    StatusMessage st;
    st.driverState = driverState_;
    st.gateState = gateState();
    st.activeTakeId = activeTakeId();
    st.hotkeyHeld = hotkeyHeld_;
    st.locked = locked_;
    st.consumersActive = consumersActive_;
    st.reason = reason;
    if (defaultInputHints_.has_value()) {
      st.defaultInputIsNextingMic = defaultInputHints_->defaultInputIsNextingMic;
      st.defaultInputAutoSwitched = defaultInputHints_->defaultInputAutoSwitched;
      st.defaultInputBusy = defaultInputHints_->defaultInputBusy;
    }
    return st;
  }

  bool canAcceptOpenGate(const GateMessage& gate, std::optional<uint64_t> currentInputEpoch) const {
    if (!gate.open || locked_ || driverState_ != DriverState::Ready) return false;
    if (gate.hotkey.has_value()) {
      if (gate.hotkey->IsDangerous() || !supportsHotkey_) return false;
      if (currentInputEpoch.has_value() && gate.inputEpoch != currentInputEpoch) return false;
    }
    return true;
  }

  bool setDefaultInputHintsSilently(const std::optional<DefaultInputHints>& hints) {
    if (hints == defaultInputHints_) return false;
    defaultInputHints_ = hints;
    return true;
  }

  std::vector<Action> updateDefaultInputHints(const std::optional<DefaultInputHints>& hints) {
    if (!setDefaultInputHintsSilently(hints)) return {};
    return {emitStatus()};
  }

  std::vector<Action> handleGate(const GateMessage& gate,
                                 std::optional<uint64_t> currentInputEpoch,
                                 double nowSec) {
    if (gate.open) return handleOpenGate(gate, currentInputEpoch, nowSec);
    return handleCloseGate(gate, nowSec);
  }

  std::vector<Action> handleKeepalive(const KeepaliveMessage& ka, double nowSec) {
    if ((phase_ == PhaseKind::ArmingHotkey || phase_ == PhaseKind::Streaming) &&
        takeId_ == ka.takeId) {
      lastKeepaliveAt_ = nowSec;
    }
    return {};
  }

  std::vector<Action> tick(double nowSec) {
    switch (phase_) {
      case PhaseKind::Muted:
        return {};
      case PhaseKind::ArmingHotkey:
        if (nowSec - lastKeepaliveAt_ >= keepaliveTimeoutSec_) {
          return forceClose(StopReason::KeepaliveTimeout);
        }
        if (nowSec >= deadline_) {
          phase_ = PhaseKind::Streaming;
          return {Action{Action::Kind::OpenAudioGate, std::nullopt, std::nullopt}, emitStatus()};
        }
        return {};
      case PhaseKind::Streaming:
        if (nowSec - lastKeepaliveAt_ >= keepaliveTimeoutSec_) {
          return forceClose(StopReason::KeepaliveTimeout);
        }
        return {};
      case PhaseKind::DrainingTail: {
        if (nowSec < deadline_) return {};
        const auto hk = activeHotkey_;
        resetPhase();
        std::vector<Action> actions;
        if (hk.has_value()) {
          actions.push_back(Action{Action::Kind::ReleaseHotkey, hk, std::nullopt});
        }
        actions.push_back(emitStatus());
        return actions;
      }
    }
    return {};
  }

  std::vector<Action> onScreenLocked() {
    const bool wasLocked = locked_;
    locked_ = true;
    if (phase_ != PhaseKind::Muted) {
      return forceClose(StopReason::ScreenLocked);
    }
    return wasLocked ? std::vector<Action>{} : std::vector<Action>{emitStatus(StopReason::ScreenLocked)};
  }

  std::vector<Action> onScreenUnlocked() {
    if (!locked_) return {};
    locked_ = false;
    // Fail-closed: unlocking never auto-reopens the mic gate.
    return {emitStatus()};
  }

  std::vector<Action> onTransportLost() {
    if (phase_ == PhaseKind::Muted) return {};
    return forceClose(StopReason::Disconnected);
  }

  std::vector<Action> onHostMuted() {
    if (phase_ == PhaseKind::Muted) return {};
    return forceClose(StopReason::HostMuted);
  }

  std::vector<Action> onDriverIOError() {
    driverState_ = DriverState::Unavailable;
    if (phase_ != PhaseKind::Muted) {
      return forceClose(StopReason::DriverIOError);
    }
    return {emitStatus(StopReason::DriverIOError)};
  }

  std::vector<Action> updateEnvironment(std::optional<DriverState> newDriverState = std::nullopt,
                                        std::optional<bool> newConsumersActive = std::nullopt,
                                        std::optional<bool> newSupportsHotkey = std::nullopt) {
    bool changed = false;
    std::optional<DriverState> droppedDriver;
    bool hotkeyDropped = false;
    if (newConsumersActive.has_value() && *newConsumersActive != consumersActive_) {
      consumersActive_ = *newConsumersActive;
      changed = true;
    }
    if (newSupportsHotkey.has_value() && *newSupportsHotkey != supportsHotkey_) {
      supportsHotkey_ = *newSupportsHotkey;
      changed = true;
      if (!*newSupportsHotkey && (activeHotkey_.has_value() || hotkeyHeld_)) {
        hotkeyDropped = true;
      }
    }
    if (newDriverState.has_value() && *newDriverState != driverState_) {
      driverState_ = *newDriverState;
      changed = true;
      if (*newDriverState != DriverState::Ready && phase_ != PhaseKind::Muted) {
        droppedDriver = *newDriverState;
      }
    }
    if (droppedDriver.has_value()) {
      const auto reason = *droppedDriver == DriverState::NotInstalled
                              ? StopReason::DriverNotInstalled
                              : StopReason::DriverIOError;
      return forceClose(reason);
    }
    if (hotkeyDropped) {
      return forceClose(StopReason::InputUnavailable);
    }
    return changed ? std::vector<Action>{emitStatus()} : std::vector<Action>{};
  }

 private:
  Action emitStatus(std::optional<StopReason> reason = std::nullopt) const {
    return Action{Action::Kind::EmitStatus, std::nullopt, makeStatus(reason)};
  }

  void resetPhase() {
    phase_ = PhaseKind::Muted;
    takeId_.clear();
    hotkeyHeld_ = false;
    activeHotkey_.reset();
    deadline_ = 0.0;
    lastKeepaliveAt_ = 0.0;
  }

  std::vector<Action> cleanupPreviousTake() {
    if (phase_ == PhaseKind::Muted) return {};
    const bool wasStreaming = (phase_ == PhaseKind::Streaming);
    const auto prevHotkey = activeHotkey_;
    resetPhase();
    std::vector<Action> actions;
    if (wasStreaming) {
      actions.push_back(Action{Action::Kind::CloseAudioGate, std::nullopt, std::nullopt});
    }
    actions.push_back(Action{Action::Kind::FlushSilence, std::nullopt, std::nullopt});
    if (prevHotkey.has_value()) {
      actions.push_back(Action{Action::Kind::ReleaseHotkey, prevHotkey, std::nullopt});
    }
    return actions;
  }

  std::vector<Action> forceClose(StopReason reason) {
    auto actions = cleanupPreviousTake();
    actions.push_back(emitStatus(reason));
    return actions;
  }

  std::vector<Action> rejectOrClose(StopReason reason) {
    if (phase_ != PhaseKind::Muted) return forceClose(reason);
    return {emitStatus(reason)};
  }

  std::vector<Action> handleOpenGate(const GateMessage& gate,
                                     std::optional<uint64_t> currentInputEpoch,
                                     double nowSec) {
    if (locked_) return rejectOrClose(StopReason::ScreenLocked);
    if (driverState_ != DriverState::Ready) {
      const auto reason = driverState_ == DriverState::NotInstalled
                              ? StopReason::DriverNotInstalled
                              : StopReason::DriverIOError;
      return rejectOrClose(reason);
    }
    if (gate.hotkey.has_value()) {
      if (gate.hotkey->IsDangerous()) return rejectOrClose(StopReason::HotkeyForbidden);
      if (!supportsHotkey_) return rejectOrClose(StopReason::InputUnavailable);
      if (currentInputEpoch.has_value() && gate.inputEpoch != currentInputEpoch) {
        return rejectOrClose(StopReason::InputUnavailable);
      }
    }

    // Idempotent refresh if the same takeId is already arming or streaming.
    if ((phase_ == PhaseKind::ArmingHotkey || phase_ == PhaseKind::Streaming) &&
        takeId_ == gate.takeId) {
      lastKeepaliveAt_ = nowSec;
      return {};
    }

    std::vector<Action> actions;
    if (phase_ != PhaseKind::Muted) {
      actions = cleanupPreviousTake();
    }

    takeId_ = gate.takeId;
    mode_ = gate.mode;
    lastKeepaliveAt_ = nowSec;

    if (gate.hotkey.has_value()) {
      activeHotkey_ = *gate.hotkey;
      hotkeyHeld_ = (gate.hotkey->mode == HotkeyMode::Hold);
      actions.push_back(Action{Action::Kind::PressHotkey, activeHotkey_, std::nullopt});
      if (gate.hotkey->preDelayMs > 0) {
        phase_ = PhaseKind::ArmingHotkey;
        deadline_ = nowSec + static_cast<double>(gate.hotkey->preDelayMs) / 1000.0;
        return actions;
      }
    }

    phase_ = PhaseKind::Streaming;
    actions.push_back(Action{Action::Kind::OpenAudioGate, std::nullopt, std::nullopt});
    actions.push_back(emitStatus());
    return actions;
  }

  std::vector<Action> handleCloseGate(const GateMessage& gate, double nowSec) {
    if (phase_ == PhaseKind::Muted || phase_ == PhaseKind::DrainingTail) return {};
    if (takeId_ != gate.takeId) return {};

    if (phase_ == PhaseKind::ArmingHotkey) {
      const auto hk = activeHotkey_;
      resetPhase();
      std::vector<Action> actions = {Action{Action::Kind::FlushSilence, std::nullopt, std::nullopt}};
      if (hk.has_value()) {
        actions.push_back(Action{Action::Kind::ReleaseHotkey, hk, std::nullopt});
      }
      actions.push_back(emitStatus());
      return actions;
    }

    // Streaming -> optional tail drain or immediate mute.
    if (activeHotkey_.has_value() && activeHotkey_->postDelayMs > 0) {
      phase_ = PhaseKind::DrainingTail;
      deadline_ = nowSec + static_cast<double>(activeHotkey_->postDelayMs) / 1000.0;
      return {
          Action{Action::Kind::CloseAudioGate, std::nullopt, std::nullopt},
          Action{Action::Kind::FlushSilence, std::nullopt, std::nullopt},
      };
    }

    const auto hk = activeHotkey_;
    resetPhase();
    std::vector<Action> actions = {
        Action{Action::Kind::CloseAudioGate, std::nullopt, std::nullopt},
        Action{Action::Kind::FlushSilence, std::nullopt, std::nullopt},
    };
    if (hk.has_value()) {
      actions.push_back(Action{Action::Kind::ReleaseHotkey, hk, std::nullopt});
    }
    actions.push_back(emitStatus());
    return actions;
  }

  PhaseKind phase_ = PhaseKind::Muted;
  DriverState driverState_ = DriverState::Unavailable;
  bool locked_ = false;
  bool consumersActive_ = false;
  bool supportsHotkey_ = false;
  bool hotkeyHeld_ = false;
  std::optional<HotkeySpec> activeHotkey_;
  std::optional<DefaultInputHints> defaultInputHints_;
  double keepaliveTimeoutSec_ = kKeepaliveTimeoutSeconds;
  std::string takeId_;
  GateMode mode_ = GateMode::Ptt;
  double deadline_ = 0.0;
  double lastKeepaliveAt_ = 0.0;
};

// Pure value-type policy governing Linux PipeWire default-source auto-switch,
// manual switch/restore, non-clobber guarantees, and startup crash recovery.
// Exact mirror of `RemoteMicDefaultInputPolicy.swift` with Linux `auto_null` support.
struct DefaultInputBackup {
  static constexpr int kCurrentVersion = 1;

  int version = kCurrentVersion;
  // Previous PipeWire source node.name, or "auto_null" / "" when host had no real mic.
  std::string previousDefaultInputUID;
  std::optional<std::string> previousDefaultInputName;
  std::string switchedAt;
  std::string sessionId;
  int32_t hostPid = 0;
  uint64_t hostStartTicks = 0;

  bool isValid() const {
    return version == kCurrentVersion &&
           previousDefaultInputUID != kPublicNodeName &&
           !sessionId.empty() && hostPid > 0;
  }
};

class RemoteMicDefaultInputPolicy {
 public:
  // Cancellable grace period after a normal speak end (after any hotkey postDelay)
  // before restoring the previous default microphone, preventing rapid back-to-back PTT flap.
  static constexpr int kTailRestoreGraceMs = 180;
  static constexpr double kTailRestoreGraceSeconds = 0.180;

  enum class SkipReason {
    DriverNotReady,
    AlreadyNextingMic,
    AlreadySwitched,
    AutoSwitchDisabled,
  };

  struct AutoSwitchInput {
    DriverState driverState = DriverState::Unavailable;
    std::string defaultInputUID;
    std::optional<std::string> defaultInputName;
    bool previousDefaultRunningSomewhere = false;
    bool consumersActive = false;
    bool autoSwitchEnabled = true;
    bool alreadyTemporarilySwitched = false;
  };

  struct AutoSwitchDecision {
    bool shouldSwitch = false;
    SkipReason skipReason = SkipReason::DriverNotReady;
    std::string previousUID;
    std::optional<std::string> previousName;
  };

  struct RestoreDecision {
    enum class Kind { Restore, ClearConfiguredDefault, SkipDifferentDefault, PreviousDeviceMissing };
    Kind kind = Kind::SkipDifferentDefault;
    std::string previousUID;
  };

  // Unified P1: on speak start (`gate.open == true`), switch unconditionally whenever
  // auto-switch is enabled, driver is ready, not already switched, and the user did not
  // already have Nexting Mic selected as their system default. Never blocks on local mic
  // activity (`previousDefaultRunningSomewhere` / `consumersActive`) and never permanently
  // latches across takes.
  static AutoSwitchDecision EvaluateAutoSwitch(const AutoSwitchInput& input) {
    if (input.driverState != DriverState::Ready) {
      return {false, SkipReason::DriverNotReady, {}, std::nullopt};
    }
    if (input.alreadyTemporarilySwitched) {
      return {false, SkipReason::AlreadySwitched, {}, std::nullopt};
    }
    if (!input.autoSwitchEnabled) {
      return {false, SkipReason::AutoSwitchDisabled, {}, std::nullopt};
    }
    if (input.defaultInputUID == kPublicNodeName) {
      return {false, SkipReason::AlreadyNextingMic, {}, std::nullopt};
    }
    return {true, SkipReason::DriverNotReady, input.defaultInputUID, input.defaultInputName};
  }

  static AutoSwitchDecision EvaluateManualSwitch(DriverState driverState,
                                                 const std::string& defaultInputUID,
                                                 const std::optional<std::string>& defaultInputName) {
    if (driverState != DriverState::Ready) {
      return {false, SkipReason::DriverNotReady, {}, std::nullopt};
    }
    if (defaultInputUID == kPublicNodeName) {
      return {false, SkipReason::AlreadyNextingMic, {}, std::nullopt};
    }
    return {true, SkipReason::DriverNotReady, defaultInputUID, defaultInputName};
  }

  // Never clobbers a manual switch to a 3rd microphone.
  // Also checks configuredDefaultInputUID so crash recovery after nexting-mic vanished
  // still cleans up WirePlumber's persisted default.configured.audio.source override.
  static RestoreDecision EvaluateRestore(const DefaultInputBackup& backup,
                                         const std::string& currentDefaultInputUID,
                                         const std::string& configuredDefaultInputUID,
                                         bool previousDevicePresent) {
    const bool stillNexting = (currentDefaultInputUID == kPublicNodeName) ||
                              (configuredDefaultInputUID == kPublicNodeName);
    if (!stillNexting) {
      return {RestoreDecision::Kind::SkipDifferentDefault, {}};
    }
    if (!backup.isValid()) {
      return {RestoreDecision::Kind::PreviousDeviceMissing, {}};
    }
    if (backup.previousDefaultInputUID.empty() || backup.previousDefaultInputUID == "auto_null") {
      return {RestoreDecision::Kind::ClearConfiguredDefault, {}};
    }
    if (!previousDevicePresent) {
      return {RestoreDecision::Kind::ClearConfiguredDefault, {}};
    }
    return {RestoreDecision::Kind::Restore, backup.previousDefaultInputUID};
  }

  static DefaultInputHints MakeHints(DriverState driverState,
                                     const std::string& defaultInputUID,
                                     bool temporarySwitchActive,
                                     bool /*previousDefaultRunningSomewhere*/ = false,
                                     bool /*consumersActive*/ = false) {
    if (driverState != DriverState::Ready) {
      return {false, false, false};
    }
    const bool isNexting = (defaultInputUID == kPublicNodeName);
    const bool autoSwitched = temporarySwitchActive && isNexting;
    // P1 switches unconditionally on speak start and never skips due to local mic activity.
    return {isNexting, autoSwitched, false};
  }
};

// Pure value-type state machine tracking P1 per-take auto-switch ownership separately from
// explicit manual pin (`switchDefaultInput`) and the cancellable 180 ms tail-restore grace timer.
struct RemoteMicDefaultInputOwnership {
  bool ownedByAutoSwitch = false;
  bool manualOverridePinned = false;
  bool tailRestorePending = false;
  double tailRestoreDeadlineSec = 0.0;

  bool temporarySwitchActive() const { return ownedByAutoSwitch || manualOverridePinned; }

  bool shouldArmTailRestore() const { return ownedByAutoSwitch && !manualOverridePinned; }

  // Called when an accepted `gate.open = true` starts a take.
  // Cancels any pending tail-restore grace timer immediately; returns true iff the caller
  // should invoke EvaluateAutoSwitch + switch to Nexting Mic.
  bool onSpeakStart() {
    tailRestorePending = false;
    tailRestoreDeadlineSec = 0.0;
    return !ownedByAutoSwitch && !manualOverridePinned;
  }

  void onAutoSwitchSucceeded() {
    ownedByAutoSwitch = true;
    tailRestorePending = false;
    tailRestoreDeadlineSec = 0.0;
  }

  void onManualPinSucceeded() {
    manualOverridePinned = true;
    tailRestorePending = false;
    tailRestoreDeadlineSec = 0.0;
  }

  // Called when a normal speak end transitions the gate back to Muted (after any postDelay).
  // Returns true iff the cancellable 180 ms tail-restore grace timer was armed.
  bool onSpeakEndNormal(double nowSec) {
    if (!shouldArmTailRestore()) return false;
    tailRestorePending = true;
    tailRestoreDeadlineSec = nowSec + RemoteMicDefaultInputPolicy::kTailRestoreGraceSeconds;
    return true;
  }

  bool shouldRestoreOnTick(double nowSec) const {
    return tailRestorePending && shouldArmTailRestore() && nowSec >= tailRestoreDeadlineSec;
  }

  // Called on immediate fail-closed events (0 ms grace):
  // - `includeManualPin == false`: host_muted, screen_locked, keepalive_timeout
  // - `includeManualPin == true`: transport/ICE loss, disconnect, quit, driver IO error, manual restore
  bool onImmediateRestore(bool includeManualPin) {
    tailRestorePending = false;
    tailRestoreDeadlineSec = 0.0;
    return includeManualPin ? temporarySwitchActive() : shouldArmTailRestore();
  }

  void clearOwnership() {
    ownedByAutoSwitch = false;
    manualOverridePinned = false;
    tailRestorePending = false;
    tailRestoreDeadlineSec = 0.0;
  }
};

}  // namespace nexting::remote_mic
