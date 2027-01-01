#include "../../windows-remote-native/src/video_adaptive_policy.hpp"

#include <gst/gst.h>

#include <cassert>
#include <chrono>
#include <cmath>
#include <iostream>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace {

using namespace nexting::video_adaptive;

void testPresetsAndFeedback() {
  assert(ParsePreset("auto") == Preset::Auto);
  assert(ParsePreset("saver") == Preset::Saver);
  assert(ParsePreset("smooth") == Preset::Smooth);
  assert(ParsePreset("sharp") == Preset::Sharp);
  assert(!ParsePreset("invalid").has_value());
  assert(!ParsePreset("").has_value());

  const auto reqLatest = EncodeFeedbackRequest(true);
  assert(IsFeedbackFrame(reqLatest));
  assert(reqLatest.find("\"latestOnly\":true") != std::string::npos);
  assert(reqLatest.find("\"video.receiver.request.v1\"") != std::string::npos);

  const auto reqReliable = EncodeFeedbackRequest(false);
  assert(IsFeedbackFrame(reqReliable));
  assert(reqReliable.find("latestOnly") == std::string::npos);

  const std::string validReport =
      "NVR1{\"type\":\"video.receiver.report.v1\",\"feedback\":{"
      "\"sequence\":7,\"decodePressure\":\"normal\",\"playoutPressure\":\"limited\","
      "\"thermalLimited\":true,\"qualityPreset\":\"smooth\",\"viewportLongestEdge\":1600}}";
  const auto parsed = ParseFeedbackReport(validReport);
  assert(parsed.has_value());
  assert(parsed->sequence == 7);
  assert(parsed->decodePressure == Pressure::Normal);
  assert(parsed->playoutPressure == Pressure::Limited);
  assert(parsed->thermalLimited);
  assert(parsed->qualityPreset == Preset::Smooth);
  assert(parsed->viewportLongestEdge == 1600);

  // Reject malformed / out-of-range frames.
  assert(!ParseFeedbackReport("{\"type\":\"video.receiver.report.v1\"}").has_value());
  assert(!ParseFeedbackReport("NVR1{\"type\":\"video.receiver.report.v1\",\"feedback\":{\"sequence\":0}}").has_value());
  assert(!ParseFeedbackReport(
      "NVR1{\"type\":\"video.receiver.report.v1\",\"feedback\":{\"sequence\":1,\"viewportLongestEdge\":100}}")
      .has_value());
  assert(!ParseFeedbackReport(
      "NVR1{\"type\":\"video.receiver.report.v1\",\"feedback\":{\"sequence\":1,\"viewportLongestEdge\":9000}}")
      .has_value());
  assert(!ParseFeedbackReport(std::string("NVR1") + std::string(600, ' ')).has_value());
}

void testViewportAndRelayCaps() {
  // Auto adapts to viewport (down to 640 floor); sharp ignores smaller viewport.
  assert(EffectiveMaximumDimension(Preset::Auto, 2560, 1440) == 1440);
  assert(EffectiveMaximumDimension(Preset::Auto, 1920, 400) == 640);
  assert(EffectiveMaximumDimension(Preset::Auto, 1280, 2560) == 1280);
  assert(EffectiveMaximumDimension(Preset::Sharp, 3840, 1280) == 3840);

  // Relay caps apply immediately even on static desktop and survive preset switches.
  ProgressiveAdaptivePolicy policy(Preset::Auto, 2560, std::nullopt);
  assert(policy.CurrentTarget().maxBitrateBps == 16'000'000);

  Sample relayStatic;
  relayStatic.activeFrames = 0;
  relayStatic.directPath = false;
  relayStatic.relayPath = true;
  relayStatic.nowMs = 1000;
  auto target = policy.Consume(relayStatic);
  assert(target.changed);
  assert(target.maxBitrateBps == 8'000'000);

  target = policy.UpdatePreferences(Preset::Sharp, std::nullopt, false, 3840);
  assert(target.changed);
  assert(target.maxBitrateBps == 12'000'000);
  assert(target.targetFps == 60);

  Sample directStatic;
  directStatic.activeFrames = 0;
  directStatic.directPath = true;
  directStatic.relayPath = false;
  directStatic.nowMs = 2000;
  target = policy.Consume(directStatic);
  assert(target.changed);
  assert(target.maxBitrateBps == 30'000'000);
}

void testLadderStepDownAndRecovery() {
  ProgressiveAdaptivePolicy policy(Preset::Auto, 2560, std::nullopt);
  assert(policy.CurrentTarget().targetFps == 30);
  assert(policy.CurrentTarget().maximumDimension == 2560);
  assert(policy.CurrentTarget().level == Level::BitrateOnly);

  int64_t now = 10'000;
  auto feed = [&](int count, const Sample& base) {
    SenderTarget last = policy.CurrentTarget();
    for (int i = 0; i < count; ++i) {
      Sample s = base;
      s.nowMs = now;
      now += 1000;
      last = policy.Consume(s);
    }
    return last;
  };

  // Moderate pressure steps FPS down first (30 -> 20 -> 15) while keeping resolution at 2560.
  Sample moderate;
  moderate.activeFrames = 20;
  moderate.playoutLimited = true;
  moderate.availableBitrateBps = 2'000'000;
  moderate.lossFraction = 0.05;
  moderate.directPath = true;
  auto t = feed(3, moderate);
  assert(t.targetFps == 20);
  assert(t.maximumDimension == 2560);
  assert(t.level == Level::FpsReduced);

  t = feed(3, moderate);
  assert(t.targetFps == 15);
  assert(t.maximumDimension == 2560);

  // Sustained severe pressure at minimum FPS steps resolution down (2560 -> 1920 -> 1600 -> 1280 floor).
  Sample severe;
  severe.activeFrames = 15;
  severe.playoutLimited = true;
  severe.availableBitrateBps = 400'000;
  severe.lossFraction = 0.12;
  severe.directPath = false;
  severe.relayPath = true;
  t = feed(5, severe);
  assert(t.targetFps == 15);
  assert(t.maximumDimension == 1920);
  assert(t.level == Level::ResolutionReduced);

  t = feed(5, severe);
  assert(t.maximumDimension == 1600);
  t = feed(5, severe);
  assert(t.maximumDimension == 1280);
  t = feed(10, severe);
  assert(t.maximumDimension == 1280);  // Readable floor never breached.

  // Clean recovery restores resolution BEFORE FPS (1280 -> 1600 -> 1920 -> 2560 -> 20 fps -> 30 fps).
  Sample healthy;
  healthy.activeFrames = 15;
  healthy.availableBitrateBps = 6'000'000;
  healthy.lossFraction = 0.0;
  healthy.directPath = true;
  healthy.relayPath = false;
  t = feed(3, healthy);
  assert(t.maximumDimension == 1600 && t.targetFps == 15);
  t = feed(3, healthy);
  assert(t.maximumDimension == 1920 && t.targetFps == 15);
  t = feed(3, healthy);
  assert(t.maximumDimension == 2560 && t.targetFps == 15);
  t = feed(3, healthy);
  assert(t.maximumDimension == 2560 && t.targetFps == 20);
  t = feed(3, healthy);
  assert(t.maximumDimension == 2560 && t.targetFps == 30 && t.level == Level::BitrateOnly);
}

void testJitterDoesNotCostFrames() {
  ProgressiveAdaptivePolicy policy(Preset::Auto, 1920, 1920);
  Sample s;
  s.activeFrames = 30;
  s.lossFraction = 0.0;
  s.playoutLimited = true;
  int64_t now = 0;
  for (int kbps : {920, 533, 544, 544, 361, 816, 4600, 4600, 12954}) {
    s.nowMs = now += 1000;
    s.availableBitrateBps = kbps * 1000;
    assert(policy.Consume(s).targetFps == 30);
  }
  s.availableBitrateBps = 350'000;
  for (int i = 0; i < 5; ++i) { s.nowMs = now += 1000; policy.Consume(s); }
  assert(policy.CurrentTarget().targetFps == 20);
}

void testLiveGStreamerAdaptiveReconfig() {
  const char* desc =
      "videotestsrc is-live=true ! video/x-raw,width=1920,height=1080,framerate=30/1"
      " ! videorate name=canvas drop-only=true max-rate=30"
      " ! videoscale ! capsfilter name=scale"
      " ! videoconvert ! video/x-raw,format=I420"
      " ! x264enc name=enc tune=zerolatency speed-preset=ultrafast threads=2 bitrate=8000 key-int-max=60"
      " ! video/x-h264,profile=constrained-baseline"
      " ! rtph264pay pt=96 config-interval=-1 aggregate-mode=zero-latency"
      " ! fakesink sync=false";
  GError* error = nullptr;
  GstElement* pipe = gst_parse_launch(desc, &error);
  assert(pipe != nullptr && error == nullptr);
  GstElement* canvas = gst_bin_get_by_name(GST_BIN(pipe), "canvas");
  GstElement* scale = gst_bin_get_by_name(GST_BIN(pipe), "scale");
  GstElement* enc = gst_bin_get_by_name(GST_BIN(pipe), "enc");
  assert(canvas && scale && enc);

  struct CapsLog {
    std::mutex mu;
    std::vector<std::pair<int, int>> canvasCaps;
    std::vector<std::pair<int, int>> encCaps;
  } log;

  auto* canvasPad = gst_element_get_static_pad(canvas, "src");
  auto* encPad = gst_element_get_static_pad(enc, "src");
  gst_pad_add_probe(canvasPad, GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM,
      [](GstPad*, GstPadProbeInfo* i, gpointer d) -> GstPadProbeReturn {
        auto* ev = GST_PAD_PROBE_INFO_EVENT(i);
        if (GST_EVENT_TYPE(ev) != GST_EVENT_CAPS) return GST_PAD_PROBE_OK;
        GstCaps* caps = nullptr;
        gst_event_parse_caps(ev, &caps);
        if (!caps || gst_caps_is_empty(caps)) return GST_PAD_PROBE_OK;
        int w = 0, h = 0;
        const auto* st = gst_caps_get_structure(caps, 0);
        if (gst_structure_get_int(st, "width", &w) && gst_structure_get_int(st, "height", &h)) {
          auto& l = *static_cast<CapsLog*>(d);
          std::lock_guard<std::mutex> lock(l.mu);
          l.canvasCaps.emplace_back(w, h);
        }
        return GST_PAD_PROBE_OK;
      }, &log, nullptr);
  gst_pad_add_probe(encPad, GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM,
      [](GstPad*, GstPadProbeInfo* i, gpointer d) -> GstPadProbeReturn {
        auto* ev = GST_PAD_PROBE_INFO_EVENT(i);
        if (GST_EVENT_TYPE(ev) != GST_EVENT_CAPS) return GST_PAD_PROBE_OK;
        GstCaps* caps = nullptr;
        gst_event_parse_caps(ev, &caps);
        if (!caps || gst_caps_is_empty(caps)) return GST_PAD_PROBE_OK;
        int w = 0, h = 0;
        const auto* st = gst_caps_get_structure(caps, 0);
        if (gst_structure_get_int(st, "width", &w) && gst_structure_get_int(st, "height", &h)) {
          auto& l = *static_cast<CapsLog*>(d);
          std::lock_guard<std::mutex> lock(l.mu);
          l.encCaps.emplace_back(w, h);
        }
        return GST_PAD_PROBE_OK;
      }, &log, nullptr);

  assert(gst_element_set_state(pipe, GST_STATE_PLAYING) != GST_STATE_CHANGE_FAILURE);
  std::this_thread::sleep_for(std::chrono::milliseconds(350));

  // Apply adaptive downscale + FPS/bitrate change.
  g_object_set(canvas, "max-rate", 15, nullptr);
  g_object_set(enc, "bitrate", static_cast<guint>(4000), "key-int-max", static_cast<guint>(30), nullptr);
  auto* downCaps = gst_caps_new_simple("video/x-raw", "width", G_TYPE_INT, 1280, "height", G_TYPE_INT, 720, nullptr);
  g_object_set(scale, "caps", downCaps, nullptr);
  gst_caps_unref(downCaps);
  std::this_thread::sleep_for(std::chrono::milliseconds(350));

  // Recover back to native passthrough.
  auto* nativeCaps = gst_caps_new_empty_simple("video/x-raw");
  g_object_set(scale, "caps", nativeCaps, nullptr);
  gst_caps_unref(nativeCaps);
  g_object_set(canvas, "max-rate", 30, nullptr);
  g_object_set(enc, "bitrate", static_cast<guint>(16000), "key-int-max", static_cast<guint>(60), nullptr);
  std::this_thread::sleep_for(std::chrono::milliseconds(350));

  auto* bus = gst_element_get_bus(pipe);
  auto* errMsg = gst_bus_pop_filtered(bus, GST_MESSAGE_ERROR);
  assert(errMsg == nullptr);
  gst_object_unref(bus);

  gst_element_set_state(pipe, GST_STATE_NULL);
  gst_object_unref(canvasPad);
  gst_object_unref(encPad);
  gst_object_unref(canvas);
  gst_object_unref(scale);
  gst_object_unref(enc);
  gst_object_unref(pipe);

  std::lock_guard<std::mutex> lock(log.mu);
  assert(!log.canvasCaps.empty());
  for (const auto& [w, h] : log.canvasCaps) {
    assert(w == 1920 && h == 1080);
  }
  bool sawNative = false, sawDownscaled = false;
  for (const auto& [w, h] : log.encCaps) {
    if (w == 1920 && h == 1080) sawNative = true;
    if (w == 1280 && h == 720) sawDownscaled = true;
  }
  assert(sawNative && sawDownscaled);
}

}  // namespace

int main(int argc, char** argv) {
  gst_init(&argc, &argv);
  testPresetsAndFeedback();
  testViewportAndRelayCaps();
  testLadderStepDownAndRecovery();
  testJitterDoesNotCostFrames();
  testLiveGStreamerAdaptiveReconfig();
  std::cout << "Linux adaptive video quality policy and live GStreamer scaling checks passed\n";
  return 0;
}
