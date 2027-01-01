#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>
#include "json.hpp"

// Pure C++17 adaptive video quality policy shared between Windows native worker
// and cross-platform unit tests. Mirrors Mac Swift `RemoteVideoQualityPreset`
// and `WebRTCProgressiveAdaptivePolicy`.
namespace nexting::video_adaptive {

constexpr int kMinAdaptiveDimension = 1280;
constexpr int kMinViewportDimension = 640;
constexpr int kMinWireViewportEdge = 320;
constexpr int kMaxWireViewportEdge = 7680;
constexpr int kBaseFloorBitrateBps = 300'000;
constexpr int kDirectFloorBitrateBps = 2'000'000;
constexpr size_t kMaxFeedbackBytes = 512;
constexpr std::string_view kFeedbackPrefix = "NVR1";

enum class Preset { Auto, Saver, Smooth, Sharp };
enum class Level { BitrateOnly, FpsReduced, ResolutionReduced };
enum class Pressure { Unknown, Normal, Limited };

struct PresetSpec {
  Preset preset;
  const char* name;
  int targetFps;
  int maxBitrateBps;
  int relayMaxBitrateBps;
  int maxDimension;
  bool adaptsToViewport;
  std::vector<int> fpsSteps;
  std::vector<int> resolutionSteps;
};

inline PresetSpec SpecFor(Preset preset) {
  switch (preset) {
    case Preset::Auto:
      return {Preset::Auto, "auto", 30, 16'000'000, 8'000'000, 2560, true, {30, 20, 15}, {2560, 1920, 1600, 1280}};
    case Preset::Saver:
      return {Preset::Saver, "saver", 30, 4'000'000, 4'000'000, 1600, true, {30, 20, 15}, {1600, 1280}};
    case Preset::Smooth:
      return {Preset::Smooth, "smooth", 60, 10'000'000, 8'000'000, 1920, true, {60, 30, 20, 15}, {1920, 1600, 1280}};
    case Preset::Sharp:
      return {Preset::Sharp, "sharp", 60, 30'000'000, 12'000'000, 3840, false, {60, 30, 20, 15}, {3840, 2560, 1920, 1600, 1280}};
  }
  return SpecFor(Preset::Auto);
}

inline int EffectiveMaximumBitrateBps(Preset preset, bool isRelay) {
  const auto spec = SpecFor(preset);
  return isRelay ? spec.relayMaxBitrateBps : spec.maxBitrateBps;
}

inline std::optional<Preset> ParsePreset(std::string_view raw) {
  if (raw == "auto") return Preset::Auto;
  if (raw == "saver") return Preset::Saver;
  if (raw == "smooth") return Preset::Smooth;
  if (raw == "sharp") return Preset::Sharp;
  return std::nullopt;
}

inline int AlignEven(int value) { return (std::max)(2, value & ~1); }

inline int EffectiveMaximumDimension(Preset preset, std::optional<int> hostLongestEdge, std::optional<int> viewportLongestEdge) {
  const auto spec = SpecFor(preset);
  int cap = spec.maxDimension;
  if (spec.adaptsToViewport && viewportLongestEdge && *viewportLongestEdge > 0) {
    const int bounded = (std::max)(kMinViewportDimension, (std::min)(kMaxWireViewportEdge, *viewportLongestEdge));
    cap = (std::min)(cap, bounded);
  }
  if (hostLongestEdge && *hostLongestEdge > 0) {
    cap = (std::min)(cap, *hostLongestEdge);
  }
  return AlignEven(cap);
}

inline std::vector<int> AdaptiveResolutionLadder(Preset preset, int effectiveCap) {
  const auto spec = SpecFor(preset);
  const int alignedCap = AlignEven(effectiveCap);
  const int floor = (std::min)(alignedCap, kMinAdaptiveDimension);
  std::vector<int> ladder{alignedCap};
  for (int step : spec.resolutionSteps) {
    if (step < alignedCap && step >= floor) {
      const int aligned = AlignEven(step);
      if (ladder.back() != aligned) ladder.push_back(aligned);
    }
  }
  if (ladder.back() > floor) ladder.push_back(AlignEven(floor));
  return ladder;
}

struct ReceiverFeedback {
  uint64_t sequence = 0;
  Pressure decodePressure = Pressure::Unknown;
  Pressure playoutPressure = Pressure::Unknown;
  bool thermalLimited = false;
  std::optional<Preset> qualityPreset;
  std::optional<int> viewportLongestEdge;
};

inline bool IsFeedbackFrame(std::string_view data) {
  return data.size() >= kFeedbackPrefix.size() && data.substr(0, kFeedbackPrefix.size()) == kFeedbackPrefix;
}

inline std::string EncodeFeedbackRequest(bool latestOnly = true) {
  nlohmann::json body = {{"type", "video.receiver.request.v1"}};
  if (latestOnly) body["latestOnly"] = true;
  return std::string(kFeedbackPrefix) + body.dump();
}

inline Pressure ParsePressure(const nlohmann::json& object, const char* key) {
  if (!object.contains(key) || !object[key].is_string()) return Pressure::Unknown;
  const auto value = object[key].get<std::string>();
  if (value == "limited") return Pressure::Limited;
  if (value == "normal") return Pressure::Normal;
  return Pressure::Unknown;
}

inline std::optional<ReceiverFeedback> ParseFeedbackReport(std::string_view data) {
  if (!IsFeedbackFrame(data) || data.size() > kMaxFeedbackBytes) return std::nullopt;
  try {
    const auto envelope = nlohmann::json::parse(data.substr(kFeedbackPrefix.size()));
    if (!envelope.is_object() || envelope.value("type", "") != "video.receiver.report.v1") return std::nullopt;
    if (!envelope.contains("feedback") || !envelope["feedback"].is_object()) return std::nullopt;
    const auto& fb = envelope["feedback"];
    if (!fb.contains("sequence") || !fb["sequence"].is_number_integer()) return std::nullopt;
    const auto seq = fb["sequence"].get<int64_t>();
    if (seq <= 0) return std::nullopt;
    ReceiverFeedback out;
    out.sequence = static_cast<uint64_t>(seq);
    out.decodePressure = ParsePressure(fb, "decodePressure");
    out.playoutPressure = ParsePressure(fb, "playoutPressure");
    out.thermalLimited = fb.contains("thermalLimited") && fb["thermalLimited"].is_boolean() && fb["thermalLimited"].get<bool>();
    if (fb.contains("qualityPreset") && fb["qualityPreset"].is_string()) {
      out.qualityPreset = ParsePreset(fb["qualityPreset"].get<std::string>());
    }
    if (fb.contains("viewportLongestEdge") && fb["viewportLongestEdge"].is_number_integer()) {
      const auto edge = fb["viewportLongestEdge"].get<int64_t>();
      if (edge < kMinWireViewportEdge || edge > kMaxWireViewportEdge) return std::nullopt;
      out.viewportLongestEdge = static_cast<int>(edge);
    }
    return out;
  } catch (...) {
    return std::nullopt;
  }
}

struct SenderTarget {
  Preset preset = Preset::Auto;
  Level level = Level::BitrateOnly;
  int maxBitrateBps = 16'000'000;
  int minBitrateBps = kBaseFloorBitrateBps;
  int targetFps = 30;
  int maximumDimension = 2560;
  double scaleResolutionDownBy = 1.0;
  bool changed = false;
};

struct Sample {
  std::optional<int> availableBitrateBps;
  std::optional<double> lossFraction;
  std::optional<int> activeFrames;
  bool playoutLimited = false;
  bool decodeLimited = false;
  bool cpuLimited = false;
  bool thermalLimited = false;
  bool bandwidthStarved = false;
  bool directPath = false;
  int64_t nowMs = 0;
  std::optional<bool> relayPath;
};

class ProgressiveAdaptivePolicy {
 public:
  explicit ProgressiveAdaptivePolicy(
      Preset preset = Preset::Auto,
      std::optional<int> hostLongestEdge = std::nullopt,
      std::optional<int> viewportLongestEdge = std::nullopt)
      : preset_(preset), hostLongestEdge_(hostLongestEdge), viewportLongestEdge_(viewportLongestEdge) {
    Recompute(false, false);
  }

  SenderTarget CurrentTarget() const { return target_; }

  SenderTarget UpdatePreferences(
      std::optional<Preset> nextPreset,
      std::optional<int> nextViewport,
      bool updateViewport,
      std::optional<int> nextHost = std::nullopt) {
    const auto prev = target_;
    if (nextPreset && *nextPreset != preset_) {
      preset_ = *nextPreset;
      fpsStepIndex_ = 0;
      resolutionStepIndex_ = 0;
      moderatePressureSamples_ = 0;
      severePressureSamples_ = 0;
      healthyRecoverySamples_ = 0;
      requiredRecoverySamples_ = kRecoverySamples;
      lastStepDownMs_.reset();
      lastStepUpMs_.reset();
    }
    if (updateViewport) viewportLongestEdge_ = nextViewport;
    if (nextHost && *nextHost > 0) hostLongestEdge_ = nextHost;
    Recompute(directPath_, relayPath_);
    target_.changed = Changed(prev, target_);
    return target_;
  }

  SenderTarget Consume(const Sample& s) {
    const auto prev = target_;
    directPath_ = s.directPath;
    if (s.relayPath.has_value()) {
      relayPath_ = *s.relayPath;
    } else if (s.directPath) {
      relayPath_ = false;
    }
    if (lastSampleMs_ && (s.nowMs - *lastSampleMs_) > 5000) {
      moderatePressureSamples_ = 0;
      severePressureSamples_ = 0;
      healthyRecoverySamples_ = 0;
      lastActiveMs_.reset();
    }
    lastSampleMs_ = s.nowMs;

    const bool hasActiveFrames = s.activeFrames.value_or(0) > 0;
    const bool stalledEncoder = s.bandwidthStarved && s.activeFrames.has_value() && *s.activeFrames == 0;
    if (!hasActiveFrames && !stalledEncoder) {
      if (!lastActiveMs_ || (s.nowMs - *lastActiveMs_) > 15000) {
        moderatePressureSamples_ = 0;
        severePressureSamples_ = 0;
        healthyRecoverySamples_ = 0;
      }
      Recompute(directPath_, relayPath_);
      target_.changed = Changed(prev, target_);
      return target_;
    }
    lastActiveMs_ = s.nowMs;

    const double loss = (s.lossFraction && std::isfinite(*s.lossFraction) && *s.lossFraction >= 0.0 && *s.lossFraction <= 1.0)
                            ? *s.lossFraction
                            : 0.0;
    const auto bitrate = (s.availableBitrateBps && *s.availableBitrateBps > 0) ? s.availableBitrateBps : std::nullopt;

    // Receiver frame delay alone is jitter, not missing bandwidth: fewer frames cannot shorten it.
    const bool proven = s.decodeLimited || s.cpuLimited || s.thermalLimited || loss >= 0.04;
    const bool moderate = proven || s.bandwidthStarved || (s.playoutLimited && bitrate && *bitrate < 600'000);
    const bool severe =
        s.bandwidthStarved
        || (bitrate && *bitrate < 600'000 && (loss >= 0.06 || s.playoutLimited || s.decodeLimited))
        || (loss >= 0.10 && s.playoutLimited);

    const auto spec = SpecFor(preset_);
    const bool atMinFps = fpsStepIndex_ + 1 >= spec.fpsSteps.size();
    const int effectiveCap = EffectiveMaximumDimension(preset_, hostLongestEdge_, viewportLongestEdge_);
    const auto resLadder = AdaptiveResolutionLadder(preset_, effectiveCap);
    const bool atMinRes = resolutionStepIndex_ + 1 >= resLadder.size();

    if (moderate) {
      healthyRecoverySamples_ = 0;
      if (!atMinFps) {
        ++moderatePressureSamples_;
        severePressureSamples_ = 0;
        const bool cooldownOk = !lastStepDownMs_ || (s.nowMs - *lastStepDownMs_) >= 3000;
        if (moderatePressureSamples_ >= (proven ? 3 : 5) && cooldownOk) {
          NoteStepDown(s.nowMs);
          ++fpsStepIndex_;
          moderatePressureSamples_ = 0;
          lastStepDownMs_ = s.nowMs;
        }
      } else if (severe && !atMinRes) {
        moderatePressureSamples_ = 0;
        ++severePressureSamples_;
        const bool cooldownOk = !lastStepDownMs_ || (s.nowMs - *lastStepDownMs_) >= 5000;
        if (severePressureSamples_ >= 5 && cooldownOk) {
          NoteStepDown(s.nowMs);
          ++resolutionStepIndex_;
          severePressureSamples_ = 0;
          lastStepDownMs_ = s.nowMs;
        }
      } else {
        severePressureSamples_ = 0;
      }
    } else {
      moderatePressureSamples_ = 0;
      severePressureSamples_ = 0;
      const bool restoringRes = resolutionStepIndex_ > 0;
      const int nextFps = fpsStepIndex_ > 0 ? spec.fpsSteps[fpsStepIndex_ - 1] : spec.targetFps;
      const bool headroom = HasRecoveryHeadroom(bitrate, restoringRes, nextFps);
      if (hasActiveFrames && loss <= 0.02 && headroom && (resolutionStepIndex_ > 0 || fpsStepIndex_ > 0)) {
        ++healthyRecoverySamples_;
        const bool cooldownOk = !lastStepUpMs_ || (s.nowMs - *lastStepUpMs_) >= 2000;
        if (healthyRecoverySamples_ >= requiredRecoverySamples_ && cooldownOk) {
          if (resolutionStepIndex_ > 0) --resolutionStepIndex_;
          else if (fpsStepIndex_ > 0) --fpsStepIndex_;
          healthyRecoverySamples_ = 0;
          lastStepUpMs_ = s.nowMs;
        }
      } else {
        healthyRecoverySamples_ = 0;
      }
    }

    Recompute(directPath_, relayPath_);
    target_.changed = Changed(prev, target_);
    return target_;
  }

 private:
  static constexpr int kRecoverySamples = 3;
  static constexpr int kMaximumRecoverySamples = 24;

  // A step down soon after a step up means the recovery was premature: ask for more proof next time.
  void NoteStepDown(int64_t nowMs) {
    if (!lastStepUpMs_) return;
    const int64_t sinceUp = nowMs - *lastStepUpMs_;
    if (sinceUp <= 10'000) requiredRecoverySamples_ = (std::min)(kMaximumRecoverySamples, requiredRecoverySamples_ * 2);
    else if (sinceUp >= 60'000) requiredRecoverySamples_ = kRecoverySamples;
  }

  bool HasRecoveryHeadroom(std::optional<int> bitrate, bool restoringRes, int nextFps) const {
    if (!bitrate) return false;
    if (restoringRes) return *bitrate >= (preset_ == Preset::Saver ? 900'000 : 1'200'000);
    if (nextFps >= 60) return *bitrate >= 3'000'000;
    return *bitrate >= (preset_ == Preset::Saver ? 800'000 : 1'000'000);
  }

  void Recompute(bool directPath, bool relayPath) {
    const auto spec = SpecFor(preset_);
    if (fpsStepIndex_ >= spec.fpsSteps.size()) fpsStepIndex_ = spec.fpsSteps.size() - 1;
    const int effectiveCap = EffectiveMaximumDimension(preset_, hostLongestEdge_, viewportLongestEdge_);
    const auto resLadder = AdaptiveResolutionLadder(preset_, effectiveCap);
    if (resolutionStepIndex_ >= resLadder.size()) resolutionStepIndex_ = resLadder.size() - 1;

    const int effectiveMaxBitrate = EffectiveMaximumBitrateBps(preset_, relayPath);
    target_.preset = preset_;
    target_.maxBitrateBps = effectiveMaxBitrate;
    target_.minBitrateBps = (std::min)(effectiveMaxBitrate, directPath ? kDirectFloorBitrateBps : kBaseFloorBitrateBps);
    target_.targetFps = spec.fpsSteps[fpsStepIndex_];
    target_.maximumDimension = resLadder[resolutionStepIndex_];
    target_.level = resolutionStepIndex_ > 0 ? Level::ResolutionReduced
                    : fpsStepIndex_ > 0      ? Level::FpsReduced
                                             : Level::BitrateOnly;
    if (hostLongestEdge_ && *hostLongestEdge_ > target_.maximumDimension && target_.maximumDimension > 0) {
      target_.scaleResolutionDownBy = (std::max)(1.0, static_cast<double>(*hostLongestEdge_) / static_cast<double>(target_.maximumDimension));
    } else {
      target_.scaleResolutionDownBy = 1.0;
    }
  }

  static bool Changed(const SenderTarget& a, const SenderTarget& b) {
    return a.preset != b.preset || a.level != b.level || a.maxBitrateBps != b.maxBitrateBps ||
           a.minBitrateBps != b.minBitrateBps || a.targetFps != b.targetFps ||
           a.maximumDimension != b.maximumDimension || std::abs(a.scaleResolutionDownBy - b.scaleResolutionDownBy) > 0.02;
  }

  Preset preset_;
  std::optional<int> hostLongestEdge_;
  std::optional<int> viewportLongestEdge_;
  bool directPath_ = false;
  bool relayPath_ = false;
  size_t fpsStepIndex_ = 0;
  size_t resolutionStepIndex_ = 0;
  int moderatePressureSamples_ = 0;
  int severePressureSamples_ = 0;
  int healthyRecoverySamples_ = 0;
  int requiredRecoverySamples_ = kRecoverySamples;
  std::optional<int64_t> lastSampleMs_;
  std::optional<int64_t> lastActiveMs_;
  std::optional<int64_t> lastStepDownMs_;
  std::optional<int64_t> lastStepUpMs_;
  SenderTarget target_{};
};

}  // namespace nexting::video_adaptive
