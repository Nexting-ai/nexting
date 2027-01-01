#include <cassert>
#include <cmath>
#include <cstdio>
#include "../src/video_adaptive_policy.hpp"

using namespace nexting::video_adaptive;

int main() {
  // 1. Verify four preset specs including P2P uncapped ceilings and TURN relay soft caps.
  assert(SpecFor(Preset::Auto).targetFps == 30 && SpecFor(Preset::Auto).maxBitrateBps == 16'000'000 && SpecFor(Preset::Auto).relayMaxBitrateBps == 8'000'000);
  assert(SpecFor(Preset::Saver).targetFps == 30 && SpecFor(Preset::Saver).maxBitrateBps == 4'000'000 && SpecFor(Preset::Saver).relayMaxBitrateBps == 4'000'000);
  assert(SpecFor(Preset::Smooth).targetFps == 60 && SpecFor(Preset::Smooth).maxBitrateBps == 10'000'000 && SpecFor(Preset::Smooth).relayMaxBitrateBps == 8'000'000);
  assert(SpecFor(Preset::Sharp).targetFps == 60 && SpecFor(Preset::Sharp).maxBitrateBps == 30'000'000 && SpecFor(Preset::Sharp).relayMaxBitrateBps == 12'000'000);

  // 2. Option A viewport cap: auto/saver/smooth follow controller window, sharp ignores small window.
  assert(EffectiveMaximumDimension(Preset::Auto, 3840, 1920) == 1920);
  assert(EffectiveMaximumDimension(Preset::Auto, 1366, 2560) == 1366);
  assert(EffectiveMaximumDimension(Preset::Sharp, 3840, 1440) == 3840);

  // 3. NVR1 feedback frame parsing.
  const auto req = EncodeFeedbackRequest(true);
  assert(IsFeedbackFrame(req));
  const std::string report =
      "NVR1{\"type\":\"video.receiver.report.v1\",\"feedback\":{\"sequence\":4,\"decodePressure\":\"normal\",\"thermalLimited\":false,\"playoutPressure\":\"limited\",\"qualityPreset\":\"sharp\",\"viewportLongestEdge\":2560}}";
  const auto parsed = ParseFeedbackReport(report);
  assert(parsed.has_value());
  assert(parsed->sequence == 4);
  assert(parsed->playoutPressure == Pressure::Limited);
  assert(parsed->qualityPreset == Preset::Sharp);
  assert(parsed->viewportLongestEdge == 2560);

  // 4. Progressive 3-tier adaptation: L1 idle guard -> L2 FPS step-down -> L3 >=1280 -> resolution-first recovery.
  ProgressiveAdaptivePolicy policy(Preset::Auto, 3840, 2560);
  assert(policy.CurrentTarget().targetFps == 30);
  assert(policy.CurrentTarget().maximumDimension == 2560);
  assert(std::abs(policy.CurrentTarget().scaleResolutionDownBy - 1.5) < 0.01);

  int64_t t = 1000;
  for (int i = 0; i < 30; ++i) {
    t += 1000;
    const auto out = policy.Consume({300'000, 0.0, 0, false, false, false, false, false, false, t, std::nullopt});
    assert(out.level == Level::BitrateOnly && out.targetFps == 30 && out.maximumDimension == 2560);
  }
  for (int i = 0; i < 3; ++i) {
    t += 1000;
    (void)policy.Consume({1'500'000, 0.05, 20, true, false, false, false, false, false, t, std::nullopt});
  }
  assert(policy.CurrentTarget().level == Level::FpsReduced);
  assert(policy.CurrentTarget().targetFps == 20);
  assert(policy.CurrentTarget().maximumDimension == 2560);

  for (int i = 0; i < 4; ++i) {
    t += 1000;
    (void)policy.Consume({1'200'000, 0.05, 18, true, false, false, false, false, false, t, std::nullopt});
  }
  assert(policy.CurrentTarget().targetFps == 15);
  assert(policy.CurrentTarget().maximumDimension == 2560);

  for (int i = 0; i < 25; ++i) {
    t += 1000;
    (void)policy.Consume({400'000, 0.09, 12, true, false, false, false, true, false, t, std::nullopt});
  }
  assert(policy.CurrentTarget().level == Level::ResolutionReduced);
  assert(policy.CurrentTarget().targetFps == 15);
  assert(policy.CurrentTarget().maximumDimension == 1280);

  // Recovery: 3s clean restores resolution first (1280 -> 1600), FPS stays 15.
  for (int i = 0; i < 3; ++i) {
    t += 1000;
    (void)policy.Consume({6'000'000, 0.0, 15, false, false, false, false, false, true, t, false});
  }
  assert(policy.CurrentTarget().maximumDimension == 1600);
  assert(policy.CurrentTarget().targetFps == 15);

  // Explicit preset switch resets steps immediately.
  const auto sharp = policy.UpdatePreferences(Preset::Sharp, std::nullopt, false, 3840);
  assert(sharp.changed && sharp.targetFps == 60 && sharp.maxBitrateBps == 30'000'000 && sharp.maximumDimension == 3840);
  assert(std::abs(sharp.scaleResolutionDownBy - 1.0) < 0.01);

  // 5. TURN relay-only soft bitrate cap (P2P direct & unknown stay uncapped).
  t += 1000;
  const auto onRelayIdle = policy.Consume({20'000'000, 0.0, 0, false, false, false, false, false, false, t, true});
  assert(onRelayIdle.changed && onRelayIdle.maxBitrateBps == 12'000'000);

  // Missing path sample keeps active relay cap without flickering.
  t += 1000;
  const auto unknownPathTick = policy.Consume({20'000'000, 0.0, 12, false, false, false, false, false, false, t, std::nullopt});
  assert(!unknownPathTick.changed && unknownPathTick.maxBitrateBps == 12'000'000);

  // Preset switches while on relay apply relay caps immediately.
  assert(policy.UpdatePreferences(Preset::Auto, std::nullopt, false, 3840).maxBitrateBps == 8'000'000);
  assert(policy.UpdatePreferences(Preset::Smooth, std::nullopt, false, 3840).maxBitrateBps == 8'000'000);
  assert(policy.UpdatePreferences(Preset::Saver, std::nullopt, false, 3840).maxBitrateBps == 4'000'000);
  assert(policy.UpdatePreferences(Preset::Sharp, std::nullopt, false, 3840).maxBitrateBps == 12'000'000);

  // Switching back to P2P direct immediately restores the uncapped 30 Mbps ceiling.
  t += 1000;
  const auto backToDirect = policy.Consume({25'000'000, 0.0, 15, false, false, false, false, false, true, t, false});
  assert(backToDirect.changed && backToDirect.maxBitrateBps == 30'000'000);

  // 6. Late frames alone are jitter: with bandwidth available they must not cost frame rate.
  ProgressiveAdaptivePolicy jitter(Preset::Auto, 1920, 1920);
  int64_t jt = 0;
  for (int kbps : {920, 533, 544, 544, 361, 816, 4600, 4600, 12954}) {
    jt += 1000;
    assert(jitter.Consume({kbps * 1000, 0.0, 30, true, false, false, false, false, false, jt, std::nullopt}).targetFps == 30);
  }

  std::puts("video_adaptive_policy tests OK");
  return 0;
}
