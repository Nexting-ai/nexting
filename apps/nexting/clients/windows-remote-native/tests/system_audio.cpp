#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <endpointvolume.h>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <stdexcept>
#include <vector>
#include "../src/system_audio_capture.hpp"

void Require(bool condition, const char* reason) { if (!condition) throw std::runtime_error(reason); }
void CounterSnapshotTest() {
  std::atomic<uint64_t> total{0}, audible{0};
  std::atomic<bool> ready{false}, producing{true};
  std::thread producer([&] {
    while (!ready.load()) std::this_thread::yield();
    // Match both native producers: total is incremented before audible.
    for (int i = 0; i < 2000000; ++i) { ++total; ++audible; }
    producing = false;
  });
  ready = true;
  uint64_t invalid = 0;
  while (producing.load()) {
    const auto counts = nexting::audio::ReadFrameCounts(total, audible);
    if (counts.audible > counts.total) ++invalid;
  }
  producer.join();
  const auto final = nexting::audio::ReadFrameCounts(total, audible);
  Require(final.total == 2000000 && final.audible == 2000000, "snapshot_final_counts_wrong");
  std::printf("audio_counter_invalid_snapshots=%llu\n", static_cast<unsigned long long>(invalid));
  Require(invalid == 0, "snapshot_audible_exceeds_total");
}
void BufferTest() {
  nexting::audio::Buffer buffer;
  Require(!nexting::audio::Audible(buffer.Pop().data(), nexting::audio::kSamples), "underflow_not_silent");
  for (int16_t i = 1; i <= 20; ++i) { nexting::audio::Frame frame{}; frame.fill(i); buffer.Push(frame); }
  Require(buffer.dropped.load() == 8, "queue_not_bounded");
  for (int16_t i = 9; i <= 20; ++i) Require(buffer.Pop().front() == i, "queue_did_not_drop_oldest");
  Require(buffer.Pop().front() == 0, "queue_underflow_not_silent");
  nexting::audio::Frame audio{}; audio[17] = -1000; buffer.Push(audio);
  Require(nexting::audio::Audible(buffer.Pop().data(), nexting::audio::kSamples), "audible_counter_failed");
  buffer.Push(audio); buffer.Clear();
  Require(buffer.Pop().front() == 0, "clear_retained_audio");
  std::atomic<bool> producing{true};
  std::thread producer([&] {
    for (int i = 0; i < 10000; ++i) {
      nexting::audio::Frame frame{}; frame.fill(static_cast<int16_t>(i % 30000)); buffer.Push(frame);
    }
    producing = false;
  });
  bool intact = true;
  while (producing.load()) {
    const auto frame = buffer.Pop();
    for (const auto sample : frame) if (sample != frame.front()) intact = false;
  }
  producer.join();
  Require(intact, "concurrent_queue_tore_frame");
}

bool EndpointMuted() {
  if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return false;
  nexting::audio::ComPtr<IMMDeviceEnumerator> enumerator;
  nexting::audio::ComPtr<IMMDevice> device;
  nexting::audio::ComPtr<IAudioEndpointVolume> volume;
  BOOL muted = FALSE;
  float scalar = 1.0f;
  HRESULT result = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator));
  if (SUCCEEDED(result)) result = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device);
  if (SUCCEEDED(result)) result = device->Activate(__uuidof(IAudioEndpointVolume), CLSCTX_ALL, nullptr, &volume);
  if (SUCCEEDED(result)) result = volume->GetMute(&muted);
  if (SUCCEEDED(result)) result = volume->GetMasterVolumeLevelScalar(&scalar);
  std::fprintf(stderr, "endpointVolumeQuery=%s muted=%d volume=%.3f\n", SUCCEEDED(result) ? "ok" : "failed", muted, static_cast<double>(scalar));
  volume.Reset(); device.Reset(); enumerator.Reset();
  CoUninitialize();
  return SUCCEEDED(result) && (muted || scalar <= 0.0001f);
}

int Tone() {
  // Generated in memory only, played by a sibling process so process-loopback
  // exclusion does not remove the test sound. Never reads an audio file/mic.
  if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return 1;
  using nexting::audio::ComPtr;
  ComPtr<IMMDeviceEnumerator> enumerator;
  ComPtr<IMMDevice> device;
  ComPtr<IAudioClient> client;
  ComPtr<IAudioRenderClient> render;
  HRESULT result = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator));
  if (SUCCEEDED(result)) result = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device);
  if (SUCCEEDED(result)) result = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &client);
  WAVEFORMATEX format{};
  format.wFormatTag = WAVE_FORMAT_PCM; format.nChannels = 1; format.nSamplesPerSec = 48000;
  format.wBitsPerSample = 16; format.nBlockAlign = 2; format.nAvgBytesPerSec = 96000;
  if (SUCCEEDED(result)) result = client->Initialize(AUDCLNT_SHAREMODE_SHARED,
      AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, 1000000, 0, &format, nullptr);
  UINT32 capacity = 0;
  if (SUCCEEDED(result)) result = client->GetBufferSize(&capacity);
  if (SUCCEEDED(result)) result = client->GetService(IID_PPV_ARGS(&render));
  if (SUCCEEDED(result)) result = client->Start();
  uint64_t index = 0;
  const auto finish = std::chrono::steady_clock::now() + std::chrono::seconds(8);
  while (SUCCEEDED(result) && std::chrono::steady_clock::now() < finish) {
    UINT32 padding = 0;
    result = client->GetCurrentPadding(&padding);
    if (FAILED(result)) break;
    const UINT32 count = capacity - padding;
    if (count > 0) {
      BYTE* data = nullptr;
      result = render->GetBuffer(count, &data);
      if (FAILED(result)) break;
      auto* samples = reinterpret_cast<int16_t*>(data);
      for (UINT32 i = 0; i < count; ++i, ++index) samples[i] = static_cast<int16_t>(3000.0 * std::sin(6.283185307179586 * 440.0 * static_cast<double>(index) / 48000.0));
      result = render->ReleaseBuffer(count, 0);
    }
    Sleep(5);
  }
  if (client) client->Stop();
  render.Reset(); client.Reset(); device.Reset(); enumerator.Reset();
  CoUninitialize();
  return SUCCEEDED(result) ? 0 : 1;
}

int main(int argc, char** argv) {
  if (argc == 2 && std::strcmp(argv[1], "--tone") == 0) return Tone();
  try {
    CounterSnapshotTest();
    BufferTest();
    if (argc == 2 && std::strcmp(argv[1], "--buffer") == 0) { std::puts("audio_buffer_pass"); return 0; }
    if (argc == 2 && std::strcmp(argv[1], "--cancel") == 0) {
      const auto start = std::chrono::steady_clock::now();
      for (int i = 0; i < 5; ++i) {
        nexting::audio::Capture capture;
        Require(capture.Start(), "capture_start_failed");
        Sleep(5);
        capture.Stop();
      }
      Require(std::chrono::steady_clock::now() - start < std::chrono::seconds(3), "capture_cancel_timeout");
      std::puts("audio_start_cancel_pass"); return 0;
    }
    const bool endpoint = argc == 2 && std::strcmp(argv[1], "--endpoint") == 0;
    const bool muted = EndpointMuted();
    nexting::audio::Capture capture(endpoint);
    Require(capture.Start(), "capture_start_failed");
    uint64_t delivered = 0, audible = 0;
    const auto started = std::chrono::steady_clock::now();
    auto next = started;
    while (std::chrono::steady_clock::now() - started < std::chrono::seconds(7)) {
      auto frame = capture.Pop(); ++delivered;
      if (nexting::audio::Audible(frame.data(), frame.size())) ++audible;
      next += std::chrono::milliseconds(10);
      std::this_thread::sleep_until(next);
    }
    const auto beforeStop = std::chrono::steady_clock::now();
    capture.Stop();
    const auto stopMs = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - beforeStop).count();
    const auto stats = capture.Stats();
    std::printf("{\"state\":\"%s\",\"captureMode\":\"%s\",\"error\":\"%s\",\"capturedFrames\":%llu,\"audibleFrames\":%llu,\"deliveredFrames\":%llu,\"deliveredAudibleFrames\":%llu,\"stopMs\":%lld}\n",
        stats.state.c_str(), stats.mode.c_str(), stats.error.c_str(),
        static_cast<unsigned long long>(stats.capturedFrames), static_cast<unsigned long long>(stats.audibleFrames),
        static_cast<unsigned long long>(delivered), static_cast<unsigned long long>(audible), static_cast<long long>(stopMs));
    Require(stats.state == "running" && stats.capturedFrames >= 50 &&
        (audible >= 50 || (endpoint && muted)) && stopMs < 1000, "loopback_audio_or_cleanup_failed");
    return 0;
  } catch (const std::exception& error) { std::fprintf(stderr, "%s\n", error.what()); return 1; }
}
