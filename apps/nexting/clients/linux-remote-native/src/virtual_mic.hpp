#pragma once

#include <gst/gst.h>

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <mutex>
#include <thread>
#include <vector>

namespace nexting::linux_remote {

// Pure userspace PipeWire virtual microphone ("Nexting Mic") backed by an
// isolated GStreamer `appsrc ! queue(leaky=downstream) ! pipewiresink mode=provide`
// pipeline. Guarantees:
// - Zero kernel driver / zero sudo / zero pactl
// - Default fail-closed gate (emits exact 0.0f digital silence while muted)
// - Bounded 120 ms mono 48 kHz Float32 ring buffer (5,760 samples)
// - Autonomous 80 ms silence watchdog in the 10 ms monotonic feeder thread
// - Immediate PipeWire node destruction on stop() or process crash (SIGKILL)
class LinuxVirtualMicPipeline {
 public:
  static constexpr size_t kSampleRate = 48000;
  static constexpr size_t kTickSamples = 480;          // 10 ms @ 48 kHz mono
  static constexpr size_t kRingCapacitySamples = 5760; // 120 ms @ 48 kHz mono
  static constexpr int64_t kSilenceWatchdogNs = 80'000'000LL; // 80 ms

  struct Metrics {
    uint64_t forwardedFrames = 0;
    uint64_t droppedMutedFrames = 0;
    uint64_t watchdogSilencedTicks = 0;
  };

  LinuxVirtualMicPipeline();
  ~LinuxVirtualMicPipeline();
  LinuxVirtualMicPipeline(const LinuxVirtualMicPipeline&) = delete;
  LinuxVirtualMicPipeline& operator=(const LinuxVirtualMicPipeline&) = delete;

  // Read-only probe: verifies `pipewiresink` GStreamer factory and PipeWire socket.
  static bool probePipeWireReady(bool* hasSocketOut = nullptr, bool* hasSinkOut = nullptr);

  // Starts the PipeWire virtual source node immediately (initially outputting silence).
  // Returns false on PipeWire unavailability (fail-open; never fatal to screen/input).
  bool start(std::function<void()> onIOError);

  // Stops the feeder thread and destroys the PipeWire node synchronously.
  void stop();

  bool isRunning() const { return running_.load(std::memory_order_acquire); }

  void setGateOpen(bool open);
  void flushSilence();

  // Called directly from WebRTC appsink new-sample thread. Never logs audio content.
  void pushPcm(const float* samples, size_t count);

  Metrics metrics() const;

 private:
  void feederLoop();
  static gboolean onOutBus(GstBus*, GstMessage* message, gpointer data);

  std::mutex ringMutex_;
  std::vector<float> ring_;
  size_t ringHead_ = 0;
  size_t ringSize_ = 0;

  std::atomic<bool> running_{false};
  std::atomic<bool> stopRequested_{false};
  std::atomic<bool> gateOpen_{false};
  std::atomic<bool> ioErrorNotified_{false};
  std::atomic<int64_t> lastIngressNs_{0};
  std::atomic<uint64_t> forwardedFrames_{0};
  std::atomic<uint64_t> droppedMutedFrames_{0};
  std::atomic<uint64_t> watchdogSilencedTicks_{0};

  GstElement* pipeline_ = nullptr;
  GstElement* appsrc_ = nullptr;
  guint busWatch_ = 0;
  std::function<void()> onIOError_;
  std::thread feederThread_;
};

}  // namespace nexting::linux_remote
