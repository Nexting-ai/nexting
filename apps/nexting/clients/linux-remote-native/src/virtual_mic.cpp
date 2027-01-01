#include "virtual_mic.hpp"

#include "remote_mic_wire.hpp"

#include <gst/app/gstappsrc.h>

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <string>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

namespace nexting::linux_remote {
namespace {

int64_t monotonicNowNs() {
  struct timespec ts {};
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return static_cast<int64_t>(ts.tv_sec) * 1'000'000'000LL + static_cast<int64_t>(ts.tv_nsec);
}

bool pipeWireSocketAccessible() {
  const char* runtimeDir = std::getenv("XDG_RUNTIME_DIR");
  std::string base = (runtimeDir && *runtimeDir)
                         ? std::string(runtimeDir)
                         : ("/run/user/" + std::to_string(static_cast<unsigned long>(getuid())));
  const char* remote = std::getenv("PIPEWIRE_REMOTE");
  const std::string sockName = (remote && *remote) ? std::string(remote) : "pipewire-0";
  const std::string path =
      (!sockName.empty() && sockName[0] == '/') ? sockName : (base + "/" + sockName);
  struct stat st {};
  if (stat(path.c_str(), &st) != 0) return false;
  return S_ISSOCK(st.st_mode) && access(path.c_str(), R_OK | W_OK) == 0;
}

}  // namespace

LinuxVirtualMicPipeline::LinuxVirtualMicPipeline() : ring_(kRingCapacitySamples, 0.0f) {}

LinuxVirtualMicPipeline::~LinuxVirtualMicPipeline() { stop(); }

bool LinuxVirtualMicPipeline::probePipeWireReady(bool* hasSocketOut, bool* hasSinkOut) {
  const bool hasSock = pipeWireSocketAccessible();
  auto* factory = gst_element_factory_find("pipewiresink");
  const bool hasSink = factory != nullptr;
  if (factory) gst_object_unref(factory);
  if (hasSocketOut) *hasSocketOut = hasSock;
  if (hasSinkOut) *hasSinkOut = hasSink;
  return hasSock && hasSink;
}

gboolean LinuxVirtualMicPipeline::onOutBus(GstBus*, GstMessage* message, gpointer data) {
  auto& self = *static_cast<LinuxVirtualMicPipeline*>(data);
  if (GST_MESSAGE_TYPE(message) == GST_MESSAGE_ERROR ||
      GST_MESSAGE_TYPE(message) == GST_MESSAGE_EOS) {
    if (!self.stopRequested_.load(std::memory_order_acquire) &&
        !self.ioErrorNotified_.exchange(true, std::memory_order_acq_rel)) {
      self.gateOpen_.store(false, std::memory_order_release);
      self.running_.store(false, std::memory_order_release);
      if (self.onIOError_) self.onIOError_();
    }
  }
  return G_SOURCE_CONTINUE;
}

bool LinuxVirtualMicPipeline::start(std::function<void()> onIOError) {
  stop();
  if (!probePipeWireReady()) return false;

  onIOError_ = std::move(onIOError);
  ioErrorNotified_.store(false, std::memory_order_release);
  gateOpen_.store(false, std::memory_order_release);
  lastIngressNs_.store(0, std::memory_order_release);
  {
    std::lock_guard<std::mutex> lock(ringMutex_);
    std::fill(ring_.begin(), ring_.end(), 0.0f);
    ringHead_ = 0;
    ringSize_ = 0;
  }

  const char* desc =
      "appsrc name=micsrc is-live=true format=time block=false max-bytes=7680 "
      "caps=\"audio/x-raw,format=F32LE,rate=48000,channels=1,layout=interleaved\" "
      "! queue max-size-buffers=4 max-size-bytes=0 max-size-time=0 leaky=downstream "
      "! pipewiresink name=micpw client-name=Nexting mode=provide";
  GError* error = nullptr;
  auto* pipe = gst_parse_launch(desc, &error);
  if (error) g_error_free(error);
  if (!pipe) return false;

  auto* src = gst_bin_get_by_name(GST_BIN(pipe), "micsrc");
  auto* pw = gst_bin_get_by_name(GST_BIN(pipe), "micpw");
  if (!src || !pw) {
    if (src) gst_object_unref(src);
    if (pw) gst_object_unref(pw);
    gst_object_unref(pipe);
    return false;
  }

  GstStructure* props = gst_structure_new(
      "props",
      "media.class", G_TYPE_STRING, "Audio/Source",
      "node.name", G_TYPE_STRING, nexting::remote_mic::kPublicNodeName,
      "node.description", G_TYPE_STRING, nexting::remote_mic::kDeviceName,
      "node.virtual", G_TYPE_STRING, "true",
      "audio.channels", G_TYPE_STRING, "1",
      "audio.rate", G_TYPE_STRING, "48000",
      "audio.position", G_TYPE_STRING, "[ MONO ]",
      nullptr);
  g_object_set(pw, "stream-properties", props, nullptr);
  gst_structure_free(props);
  gst_object_unref(pw);

  auto* bus = gst_element_get_bus(pipe);
  busWatch_ = gst_bus_add_watch(bus, onOutBus, this);
  gst_object_unref(bus);

  if (gst_element_set_state(pipe, GST_STATE_PLAYING) == GST_STATE_CHANGE_FAILURE) {
    if (busWatch_) g_source_remove(std::exchange(busWatch_, 0u));
    gst_element_set_state(pipe, GST_STATE_NULL);
    gst_object_unref(src);
    gst_object_unref(pipe);
    return false;
  }

  pipeline_ = pipe;
  appsrc_ = src;
  stopRequested_.store(false, std::memory_order_release);
  running_.store(true, std::memory_order_release);
  feederThread_ = std::thread(&LinuxVirtualMicPipeline::feederLoop, this);
  return true;
}

void LinuxVirtualMicPipeline::stop() {
  stopRequested_.store(true, std::memory_order_release);
  gateOpen_.store(false, std::memory_order_release);
  running_.store(false, std::memory_order_release);
  if (feederThread_.joinable()) {
    feederThread_.join();
  }
  if (busWatch_) {
    g_source_remove(std::exchange(busWatch_, 0u));
  }
  if (pipeline_) {
    gst_element_set_state(pipeline_, GST_STATE_NULL);
    gst_object_unref(std::exchange(pipeline_, nullptr));
  }
  if (appsrc_) {
    gst_object_unref(std::exchange(appsrc_, nullptr));
  }
  {
    std::lock_guard<std::mutex> lock(ringMutex_);
    std::fill(ring_.begin(), ring_.end(), 0.0f);
    ringHead_ = 0;
    ringSize_ = 0;
  }
  onIOError_ = nullptr;
}

void LinuxVirtualMicPipeline::setGateOpen(bool open) {
  gateOpen_.store(open, std::memory_order_release);
  std::lock_guard<std::mutex> lock(ringMutex_);
  std::fill(ring_.begin(), ring_.end(), 0.0f);
  ringHead_ = 0;
  ringSize_ = 0;
  if (!open) {
    lastIngressNs_.store(0, std::memory_order_release);
  }
}

void LinuxVirtualMicPipeline::flushSilence() {
  lastIngressNs_.store(0, std::memory_order_release);
  std::lock_guard<std::mutex> lock(ringMutex_);
  std::fill(ring_.begin(), ring_.end(), 0.0f);
  ringHead_ = 0;
  ringSize_ = 0;
}

void LinuxVirtualMicPipeline::pushPcm(const float* samples, size_t count) {
  if (!samples || count == 0) return;
  if (!gateOpen_.load(std::memory_order_acquire) || !running_.load(std::memory_order_acquire)) {
    droppedMutedFrames_.fetch_add(count, std::memory_order_relaxed);
    return;
  }

  std::lock_guard<std::mutex> lock(ringMutex_);
  if (!gateOpen_.load(std::memory_order_acquire)) {
    droppedMutedFrames_.fetch_add(count, std::memory_order_relaxed);
    return;
  }

  // Keep only the most recent kRingCapacitySamples so bursts never accumulate latency.
  size_t startOffset = 0;
  if (count > kRingCapacitySamples) {
    startOffset = count - kRingCapacitySamples;
    count = kRingCapacitySamples;
  }
  if (ringSize_ + count > kRingCapacitySamples) {
    const size_t drop = (ringSize_ + count) - kRingCapacitySamples;
    ringHead_ = (ringHead_ + drop) % kRingCapacitySamples;
    ringSize_ -= drop;
  }
  for (size_t i = 0; i < count; ++i) {
    float s = samples[startOffset + i];
    if (!std::isfinite(s)) s = 0.0f;
    else s = std::clamp(s, -1.0f, 1.0f);
    ring_[(ringHead_ + ringSize_) % kRingCapacitySamples] = s;
    ++ringSize_;
  }
  lastIngressNs_.store(monotonicNowNs(), std::memory_order_release);
  forwardedFrames_.fetch_add(count, std::memory_order_relaxed);
}

LinuxVirtualMicPipeline::Metrics LinuxVirtualMicPipeline::metrics() const {
  return {
      forwardedFrames_.load(std::memory_order_relaxed),
      droppedMutedFrames_.load(std::memory_order_relaxed),
      watchdogSilencedTicks_.load(std::memory_order_relaxed),
  };
}

void LinuxVirtualMicPipeline::feederLoop() {
  constexpr int64_t kTickNs = 10'000'000LL;  // 10 ms
  constexpr size_t kTickBytes = kTickSamples * sizeof(float);

  int64_t nextWakeNs = monotonicNowNs();
  GstClockTime pts = 0;
  std::vector<float> chunk(kTickSamples, 0.0f);

  while (!stopRequested_.load(std::memory_order_acquire)) {
    const int64_t nowNs = monotonicNowNs();
    const bool gateOpen = gateOpen_.load(std::memory_order_acquire);
    const int64_t lastIngress = lastIngressNs_.load(std::memory_order_acquire);
    const bool watchdogFresh =
        gateOpen && lastIngress > 0 && (nowNs - lastIngress) <= kSilenceWatchdogNs;

    if (!watchdogFresh) {
      std::fill(chunk.begin(), chunk.end(), 0.0f);
      if (gateOpen && lastIngress > 0) {
        watchdogSilencedTicks_.fetch_add(1, std::memory_order_relaxed);
        std::lock_guard<std::mutex> lock(ringMutex_);
        if (ringSize_ > 0) {
          std::fill(ring_.begin(), ring_.end(), 0.0f);
          ringHead_ = 0;
          ringSize_ = 0;
        }
      }
    } else {
      std::lock_guard<std::mutex> lock(ringMutex_);
      const size_t avail = std::min(kTickSamples, ringSize_);
      for (size_t i = 0; i < avail; ++i) {
        chunk[i] = ring_[(ringHead_ + i) % kRingCapacitySamples];
        ring_[(ringHead_ + i) % kRingCapacitySamples] = 0.0f;
      }
      ringHead_ = (ringHead_ + avail) % kRingCapacitySamples;
      ringSize_ -= avail;
      if (avail < kTickSamples) {
        std::fill(chunk.begin() + static_cast<std::ptrdiff_t>(avail), chunk.end(), 0.0f);
      }
    }

    GstBuffer* buf = gst_buffer_new_allocate(nullptr, kTickBytes, nullptr);
    if (buf) {
      GstMapInfo map{};
      if (gst_buffer_map(buf, &map, GST_MAP_WRITE)) {
        std::memcpy(map.data, chunk.data(), kTickBytes);
        gst_buffer_unmap(buf, &map);
      }
      GST_BUFFER_PTS(buf) = pts;
      GST_BUFFER_DURATION(buf) = static_cast<GstClockTime>(kTickNs);
      pts += static_cast<GstClockTime>(kTickNs);
      const GstFlowReturn ret = gst_app_src_push_buffer(GST_APP_SRC(appsrc_), buf);
      if (ret != GST_FLOW_OK && ret != GST_FLOW_FLUSHING &&
          !stopRequested_.load(std::memory_order_acquire)) {
        if (!ioErrorNotified_.exchange(true, std::memory_order_acq_rel)) {
          gateOpen_.store(false, std::memory_order_release);
          running_.store(false, std::memory_order_release);
          if (onIOError_) onIOError_();
        }
        break;
      }
    }

    nextWakeNs += kTickNs;
    const int64_t afterNs = monotonicNowNs();
    if (nextWakeNs < afterNs - 50'000'000LL) {
      nextWakeNs = afterNs;
    }
    struct timespec wakeTs {};
    wakeTs.tv_sec = static_cast<time_t>(nextWakeNs / 1'000'000'000LL);
    wakeTs.tv_nsec = static_cast<long>(nextWakeNs % 1'000'000'000LL);
    while (!stopRequested_.load(std::memory_order_acquire) &&
           clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &wakeTs, nullptr) == EINTR) {
    }
  }
}

}  // namespace nexting::linux_remote
