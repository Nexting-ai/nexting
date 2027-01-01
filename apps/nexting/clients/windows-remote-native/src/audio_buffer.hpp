#pragma once
#include <array>
#include <atomic>
#include <cstdint>
#include <mutex>

namespace nexting::audio {
constexpr size_t kSamples = 480;
constexpr size_t kQueueFrames = 12;
using Frame = std::array<int16_t, kSamples>;
struct FrameCounts { uint64_t total; uint64_t audible; };
inline FrameCounts ReadFrameCounts(const std::atomic<uint64_t>& total, const std::atomic<uint64_t>& audible) {
  // Both producers increment total before audible and never reset counters.
  // With sequentially consistent atomics, audible-first reading guarantees
  // every observed audible frame is included in the subsequently read total.
  const auto heard = audible.load();
  return {total.load(), heard};
}
inline bool Audible(const int16_t* samples, size_t count) {
  // About -50 dBFS; count audible blocks, never retain content in diagnostics.
  for (size_t i = 0; i < count; ++i) if (samples[i] > 100 || samples[i] < -100) return true;
  return false;
}

class Buffer {
  std::mutex mutex_;
  std::array<Frame, kQueueFrames> frames_{};
  size_t head_ = 0, size_ = 0;
 public:
  std::atomic<uint64_t> dropped{0}, underflows{0};
  void Push(const Frame& frame) {
    // Capture never waits for the consumer, including while it enters WebRTC.
    std::unique_lock<std::mutex> lock(mutex_, std::try_to_lock);
    if (!lock.owns_lock()) { ++dropped; return; }
    if (size_ == kQueueFrames) { head_ = (head_ + 1) % kQueueFrames; --size_; ++dropped; }
    frames_[(head_ + size_) % kQueueFrames] = frame;
    ++size_;
  }
  Frame Pop() {
    std::unique_lock<std::mutex> lock(mutex_, std::try_to_lock);
    if (!lock.owns_lock() || size_ == 0) { ++underflows; return {}; }
    const auto frame = frames_[head_];
    frames_[head_] = {};
    head_ = (head_ + 1) % kQueueFrames;
    --size_;
    return frame;
  }
  void Clear() {
    std::lock_guard<std::mutex> lock(mutex_);
    frames_ = {}; head_ = 0; size_ = 0;
  }
};
}  // namespace nexting::audio
