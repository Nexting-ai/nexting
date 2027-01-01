#pragma once
#include <condition_variable>
#include "system_audio_capture.hpp"
#include "rtc_audio_source.h"

namespace nexting::audio {
class Sender {
  Capture capture_;
  libwebrtc::scoped_refptr<libwebrtc::RTCAudioSource> source_;
  std::atomic<bool> stopping_{false};
  std::atomic<bool> deliveryFailed_{false};
  std::mutex mutex_;
  std::condition_variable wake_;
  std::thread delivery_;
 public:
  explicit Sender(libwebrtc::scoped_refptr<libwebrtc::RTCAudioSource> source) : source_(source) {}
  ~Sender() { Stop(); }
  bool Start() {
    if (!capture_.Start()) return false;
    try {
      delivery_ = std::thread([this] {
        try {
          auto next = std::chrono::steady_clock::now();
          while (!stopping_.load()) {
            const auto frame = capture_.Pop();
            if (stopping_.load()) break;
            source_->CaptureFrame(frame.data(), 16, 48000, 1, frame.size());
            next += std::chrono::milliseconds(10);
            const auto now = std::chrono::steady_clock::now();
            if (next < now) next = now + std::chrono::milliseconds(10);
            std::unique_lock<std::mutex> lock(mutex_);
            wake_.wait_until(lock, next, [this] { return stopping_.load(); });
          }
        } catch (...) { deliveryFailed_ = true; capture_.RequestStop(); }
      });
      return true;
    } catch (...) { capture_.Stop(); return false; }
  }
  void RequestStop() {
    stopping_ = true;
    wake_.notify_all();
    capture_.RequestStop();
  }
  void Stop() {
    RequestStop();
    if (delivery_.joinable()) delivery_.join();
    capture_.Stop();
  }
  CaptureStats Stats() const {
    auto stats = capture_.Stats();
    if (deliveryFailed_) { stats.state = "failed"; stats.error = "audio_delivery_failed"; }
    return stats;
  }
};
}  // namespace nexting::audio
