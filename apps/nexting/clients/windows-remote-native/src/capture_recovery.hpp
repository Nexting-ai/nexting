#pragma once
#include <algorithm>
#include <array>
#include <cstdint>

// Pure C++17 bounded recovery policy for Windows desktop capture and display
// topology changes. Kept free of Win32/WebRTC headers so unit tests can verify
// every backoff, secure-desktop pause, stall, and fatal transition directly.
namespace nexting::capture_recovery {

constexpr int kMaxAttempts = 3;
constexpr std::array<int64_t, kMaxAttempts> kBackoffMs = {250, 750, 1500};
constexpr int64_t kHealthyStableMs = 5000;
constexpr int64_t kPostRebuildFrameTimeoutMs = 5000;
constexpr int64_t kConnectedInitialFrameTimeoutMs = 8000;

enum class Action { None, Rebuild, Fatal };

struct Observation {
  int64_t nowMs = 0;
  bool topologyChanged = false;
  bool captureHealthy = true;
  bool capturerRunning = true;
  bool interactiveDesktop = true;
  bool peerConnected = false;
  uint64_t framesSinceStart = 0;
};

class Policy {
 public:
  void Reset(int64_t nowMs) noexcept {
    started_ = true;
    startedAtMs_ = nowMs;
    incidentActive_ = false;
    awaitingPostRebuildFrame_ = false;
    attempts_ = 0;
    nextAttemptAtMs_ = 0;
    healthySinceMs_ = 0;
    fatalEmitted_ = false;
  }

  Action Evaluate(const Observation& obs) noexcept {
    if (fatalEmitted_) return Action::None;

    // On a secure desktop (UAC / lock screen / session-0) DXGI capture is
    // expected to pause; keep input gated without burning rebuild attempts.
    if (!obs.interactiveDesktop) {
      healthySinceMs_ = 0;
      return Action::None;
    }

    const int64_t elapsedSinceStart = started_ && obs.nowMs >= startedAtMs_
        ? (obs.nowMs - startedAtMs_)
        : 0;
    const bool postRebuildStalled =
        awaitingPostRebuildFrame_ && obs.framesSinceStart == 0 && elapsedSinceStart >= kPostRebuildFrameTimeoutMs;
    const bool initialConnectedStalled =
        obs.peerConnected && obs.framesSinceStart == 0 && elapsedSinceStart >= kConnectedInitialFrameTimeoutMs;
    const bool unhealthy =
        obs.topologyChanged || !obs.captureHealthy || !obs.capturerRunning || postRebuildStalled || initialConnectedStalled;

    if (!unhealthy) {
      incidentActive_ = false;
      nextAttemptAtMs_ = 0;
      if (obs.framesSinceStart > 0) {
        awaitingPostRebuildFrame_ = false;
        if (healthySinceMs_ == 0) healthySinceMs_ = obs.nowMs;
        if (attempts_ > 0 && obs.nowMs - healthySinceMs_ >= kHealthyStableMs) {
          attempts_ = 0;
        }
      }
      return Action::None;
    }

    healthySinceMs_ = 0;
    if (attempts_ >= kMaxAttempts) {
      fatalEmitted_ = true;
      return Action::Fatal;
    }

    if (!incidentActive_) {
      incidentActive_ = true;
      const int idx = (std::min)(attempts_, kMaxAttempts - 1);
      nextAttemptAtMs_ = obs.nowMs + kBackoffMs[static_cast<size_t>(idx)];
      return Action::None;
    }

    if (obs.nowMs >= nextAttemptAtMs_) {
      return Action::Rebuild;
    }
    return Action::None;
  }

  Action OnRebuildResult(int64_t nowMs, bool succeeded) noexcept {
    if (fatalEmitted_) return Action::None;
    ++attempts_;
    healthySinceMs_ = 0;
    if (succeeded) {
      started_ = true;
      startedAtMs_ = nowMs;
      incidentActive_ = false;
      awaitingPostRebuildFrame_ = true;
      nextAttemptAtMs_ = 0;
      return Action::None;
    }
    if (attempts_ >= kMaxAttempts) {
      fatalEmitted_ = true;
      return Action::Fatal;
    }
    incidentActive_ = true;
    const int idx = (std::min)(attempts_, kMaxAttempts - 1);
    nextAttemptAtMs_ = nowMs + kBackoffMs[static_cast<size_t>(idx)];
    return Action::None;
  }

  int attempts() const noexcept { return attempts_; }
  bool incidentActive() const noexcept { return incidentActive_; }
  bool awaitingPostRebuildFrame() const noexcept { return awaitingPostRebuildFrame_; }

 private:
  bool started_ = false;
  int64_t startedAtMs_ = 0;
  bool incidentActive_ = false;
  bool awaitingPostRebuildFrame_ = false;
  int attempts_ = 0;
  int64_t nextAttemptAtMs_ = 0;
  int64_t healthySinceMs_ = 0;
  bool fatalEmitted_ = false;
};

}  // namespace nexting::capture_recovery
