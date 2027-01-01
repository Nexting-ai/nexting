#pragma once

// Win32 IOCTL feeder client targeting `\\.\NextingMicFeeder` exposed by
// `NextingMic.sys` (KMDF Control Device).
//
// Bridges WebRTC's AudioTrackSink::OnData thread cleanly through a bounded
// 120 ms ring to a dedicated TIME_CRITICAL feeder thread issuing
// METHOD_BUFFERED IOCTL_NEXTING_MIC_WRITE_PCM packets. Defaults fail-closed.

#ifdef _WIN32

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <deque>
#include <functional>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "../../../windows/NextingMicDriver/include/NextingMicIoctl.h"
#include "virtual_mic_protocol.hpp"

namespace nexting::virtual_mic {

struct DriverTelemetry {
  DriverState state = DriverState::NotInstalled;
  bool consumersActive = false;
  bool staleSilenced = true;
  uint32_t activeCaptureStreams = 0;
  uint32_t activeWriterPid = 0;
  std::string version;
};

inline DriverTelemetry ProbeWindowsDriverTelemetry() {
  DriverTelemetry result{};
  HANDLE h = CreateFileW(NEXTING_MIC_WIN32_DEVICE_PATH_W, GENERIC_READ,
                         FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                         OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) {
    const DWORD err = GetLastError();
    result.state = (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND)
                       ? DriverState::NotInstalled
                       : DriverState::Unavailable;
    return result;
  }

  NEXTING_MIC_STATUS_OUT out{};
  DWORD returned = 0;
  const BOOL ok = DeviceIoControl(h, IOCTL_NEXTING_MIC_GET_STATUS, nullptr, 0,
                                  &out, sizeof(out), &returned, nullptr);
  CloseHandle(h);
  if (!ok || returned < sizeof(out) || out.Version != NEXTING_MIC_ABI_VERSION) {
    result.state = DriverState::Unavailable;
    return result;
  }

  result.state = DriverState::Ready;
  result.activeCaptureStreams = out.ActiveCaptureStreams;
  result.consumersActive = out.ActiveCaptureStreams > 0u;
  result.staleSilenced = out.IsStaleSilenced != 0u;
  result.activeWriterPid = out.ActiveWriterPid;
  result.version = std::to_string(out.DriverMajor) + "." +
                   std::to_string(out.DriverMinor) + "." +
                   std::to_string(out.DriverPatch);
  return result;
}

class DriverFeeder {
public:
  static constexpr size_t kMaxQueuedBlocks = 12u; // 120 ms bounded latency

  DriverFeeder() = default;
  DriverFeeder(const DriverFeeder &) = delete;
  DriverFeeder &operator=(const DriverFeeder &) = delete;
  ~DriverFeeder() { Stop(); }

  bool Start(std::function<void()> onIoError = {}) {
    Stop();
    onIoError_ = std::move(onIoError);
    handle_ = CreateFileW(NEXTING_MIC_WIN32_DEVICE_PATH_W,
                          GENERIC_READ | GENERIC_WRITE,
                          FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                          OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (handle_ == INVALID_HANDLE_VALUE) {
      return false;
    }

    stopping_.store(false);
    ioErrorNotified_.store(false);
    gateOpen_.store(false);
    sequence_.store(0);
    worker_ = std::thread([this] { FeederLoop(); });
    return true;
  }

  void Stop() {
    gateOpen_.store(false);
    {
      std::lock_guard<std::mutex> lock(queueMutex_);
      stopping_.store(true);
      queue_.clear();
    }
    queueCv_.notify_all();
    if (worker_.joinable()) {
      worker_.join();
    }
    if (handle_ != INVALID_HANDLE_VALUE) {
      DWORD returned = 0;
      (void)DeviceIoControl(handle_, IOCTL_NEXTING_MIC_FLUSH, nullptr, 0,
                            nullptr, 0, &returned, nullptr);
      CloseHandle(handle_);
      handle_ = INVALID_HANDLE_VALUE;
    }
  }

  bool IsStarted() const {
    return handle_ != INVALID_HANDLE_VALUE && !stopping_.load();
  }

  void SetGateOpen(bool open) {
    if (!open) {
      gateOpen_.store(false);
      Flush();
    } else {
      {
        std::lock_guard<std::mutex> lock(queueMutex_);
        queue_.clear();
      }
      ioErrorNotified_.store(false);
      gateOpen_.store(true);
    }
  }

  void Flush() {
    {
      std::lock_guard<std::mutex> lock(queueMutex_);
      queue_.clear();
    }
    if (handle_ != INVALID_HANDLE_VALUE) {
      DWORD returned = 0;
      (void)DeviceIoControl(handle_, IOCTL_NEXTING_MIC_FLUSH, nullptr, 0,
                            nullptr, 0, &returned, nullptr);
    }
  }

  // Called directly from WebRTC audio thread (AudioTrackSink::OnData).
  // Non-blocking: drops immediately if gate is closed or queue is contended.
  void PushPcm(const int16_t *data, size_t frames, int sampleRate,
               size_t channels) noexcept {
    if (!data || frames == 0u || sampleRate < 8000 || sampleRate > 192000 ||
        channels == 0u || channels > 2u || frames > 48000u) {
      return;
    }
    if (!gateOpen_.load(std::memory_order_acquire) ||
        stopping_.load(std::memory_order_acquire)) {
      droppedMutedFrames_.fetch_add(frames, std::memory_order_relaxed);
      return;
    }

    try {
      // Stage 1: Downmix to mono int16 at source sample rate.
      std::vector<int16_t> mono(frames);
      if (channels == 1u) {
        std::memcpy(mono.data(), data, frames * sizeof(int16_t));
      } else {
        for (size_t i = 0; i < frames; ++i) {
          const int32_t mixed = (static_cast<int32_t>(data[i * 2u]) +
                                 static_cast<int32_t>(data[i * 2u + 1u])) /
                                2;
          mono[i] = static_cast<int16_t>(std::clamp(mixed, -32768, 32767));
        }
      }

      // Stage 2: Fast path (48 kHz) or linear resample to 48 kHz.
      std::vector<int16_t> resampled;
      const std::vector<int16_t> *finalMono = &mono;
      if (sampleRate != kSampleRate) {
        const size_t outFrames = std::max<size_t>(
            1u, static_cast<size_t>(std::llround(static_cast<double>(frames) *
                                                 kSampleRate / sampleRate)));
        resampled.resize(outFrames);
        const double ratio = outFrames > 1u
                                 ? static_cast<double>(frames - 1u) /
                                       static_cast<double>(outFrames - 1u)
                                 : 0.0;
        for (size_t i = 0; i < outFrames; ++i) {
          const double pos = static_cast<double>(i) * ratio;
          const size_t idx0 =
              std::min<size_t>(static_cast<size_t>(pos), frames - 1u);
          const size_t idx1 = std::min<size_t>(idx0 + 1u, frames - 1u);
          const double frac = pos - static_cast<double>(idx0);
          const double val = static_cast<double>(mono[idx0]) * (1.0 - frac) +
                             static_cast<double>(mono[idx1]) * frac;
          resampled[i] = static_cast<int16_t>(std::clamp(
              static_cast<int32_t>(std::llround(val)), -32768, 32767));
        }
        finalMono = &resampled;
      }

      // Stage 3: Enqueue in chunks <= NEXTING_MIC_MAX_WRITE_FRAMES.
      size_t offset = 0u;
      while (offset < finalMono->size()) {
        const size_t chunk = std::min<size_t>(NEXTING_MIC_MAX_WRITE_FRAMES,
                                              finalMono->size() - offset);
        std::vector<int16_t> block(
            finalMono->begin() + static_cast<ptrdiff_t>(offset),
            finalMono->begin() + static_cast<ptrdiff_t>(offset + chunk));
        offset += chunk;
        {
          std::unique_lock<std::mutex> lock(queueMutex_, std::try_to_lock);
          if (!lock.owns_lock())
            break;
          while (queue_.size() >= kMaxQueuedBlocks)
            queue_.pop_front();
          queue_.push_back(std::move(block));
        }
        queueCv_.notify_one();
      }
    } catch (...) {
      // Never throw across WebRTC audio callback boundary.
    }
  }

  uint64_t ForwardedFrames() const {
    return forwardedFrames_.load(std::memory_order_relaxed);
  }
  uint64_t DroppedMutedFrames() const {
    return droppedMutedFrames_.load(std::memory_order_relaxed);
  }

private:
  void FeederLoop() {
    (void)SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);
    std::vector<uint8_t> ioctlBuf;

    for (;;) {
      std::vector<int16_t> block;
      {
        std::unique_lock<std::mutex> lock(queueMutex_);
        queueCv_.wait(lock,
                      [this] { return stopping_.load() || !queue_.empty(); });
        if (stopping_.load())
          return;
        block = std::move(queue_.front());
        queue_.pop_front();
      }
      if (!gateOpen_.load(std::memory_order_acquire) || block.empty() ||
          handle_ == INVALID_HANDLE_VALUE) {
        continue;
      }

      const size_t payloadBytes = block.size() * sizeof(int16_t);
      const size_t totalBytes =
          sizeof(NEXTING_MIC_WRITE_PCM_HEADER) + payloadBytes;
      if (ioctlBuf.size() < totalBytes)
        ioctlBuf.resize(totalBytes);
      auto *pkt = reinterpret_cast<NEXTING_MIC_WRITE_PCM_IN *>(ioctlBuf.data());
      pkt->Header.Version = NEXTING_MIC_ABI_VERSION;
      pkt->Header.SampleRate = NEXTING_MIC_SAMPLE_RATE;
      pkt->Header.Channels = NEXTING_MIC_FEEDER_CHANNELS;
      pkt->Header.FrameCount = static_cast<uint32_t>(block.size());
      pkt->Header.Sequence = sequence_.fetch_add(1u) + 1u;
      std::memcpy(pkt->Samples, block.data(), payloadBytes);

      DWORD returned = 0;
      const BOOL ok = DeviceIoControl(
          handle_, IOCTL_NEXTING_MIC_WRITE_PCM, ioctlBuf.data(),
          static_cast<DWORD>(totalBytes), nullptr, 0, &returned, nullptr);
      if (ok) {
        forwardedFrames_.fetch_add(block.size(), std::memory_order_relaxed);
      } else {
        gateOpen_.store(false);
        if (!ioErrorNotified_.exchange(true) && onIoError_) {
          try {
            onIoError_();
          } catch (...) {
          }
        }
      }
    }
  }

  HANDLE handle_ = INVALID_HANDLE_VALUE;
  std::function<void()> onIoError_;
  std::mutex queueMutex_;
  std::condition_variable queueCv_;
  std::deque<std::vector<int16_t>> queue_;
  std::thread worker_;
  std::atomic<bool> stopping_{true};
  std::atomic<bool> gateOpen_{false};
  std::atomic<bool> ioErrorNotified_{false};
  std::atomic<uint64_t> sequence_{0};
  std::atomic<uint64_t> forwardedFrames_{0};
  std::atomic<uint64_t> droppedMutedFrames_{0};
};

} // namespace nexting::virtual_mic

#endif // _WIN32
