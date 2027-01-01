#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <mmdeviceapi.h>
#include <wrl/implements.h>
#include <wrl/client.h>
#include <chrono>
#include <memory>
#include <string>
#include <thread>
#include "audio_buffer.hpp"
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "mmdevapi.lib")

namespace nexting::audio {
using Microsoft::WRL::ComPtr;
class Event {
  HANDLE handle_;
 public:
  explicit Event(bool manual = false) : handle_(CreateEventW(nullptr, manual ? TRUE : FALSE, FALSE, nullptr)) {}
  ~Event() { if (handle_) CloseHandle(handle_); }
  Event(const Event&) = delete;
  Event& operator=(const Event&) = delete;
  HANDLE Get() const { return handle_; }
};

// The asynchronous operation owns this COM callback after a bounded wait times
// out. Its event/client stay alive; it never refers to the Capture instance.
class Activation final : public Microsoft::WRL::RuntimeClass<
    Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::ClassicCom>,
    Microsoft::WRL::FtmBase, IActivateAudioInterfaceCompletionHandler> {
 public:
  Event ready;
  HRESULT result = E_PENDING;
  ComPtr<IAudioClient> client;
  STDMETHOD(ActivateCompleted)(IActivateAudioInterfaceAsyncOperation* operation) override {
    HRESULT activation = E_FAIL;
    ComPtr<IUnknown> activated;
    result = operation->GetActivateResult(&activation, &activated);
    if (SUCCEEDED(result)) result = activation;
    if (SUCCEEDED(result)) result = activated.As(&client);
    SetEvent(ready.Get());
    return S_OK;
  }
};

struct CaptureStats {
  std::string state = "disabled", error = "none", mode = "none";
  uint64_t capturedFrames = 0, audibleFrames = 0, droppedFrames = 0, underflows = 0;
};

class Capture {
  Buffer queue_;
  Event stop_{true};
  std::thread thread_;
  mutable std::mutex stateMutex_;
  std::string state_ = "disabled", error_ = "none", mode_ = "none";
  std::atomic<uint64_t> captured_{0}, audible_{0};
  Frame partial_{};
  size_t partialSize_ = 0;
  bool forceEndpoint_ = false;
  void State(const char* state, const char* error, const char* mode = nullptr) {
    std::lock_guard<std::mutex> lock(stateMutex_);
    state_ = state; error_ = error;
    if (mode) mode_ = mode;
  }
  bool Stopping() const { return WaitForSingleObject(stop_.Get(), 0) != WAIT_TIMEOUT; }
  HRESULT ProcessClient(ComPtr<IAudioClient>& client) {
    auto callback = Microsoft::WRL::Make<Activation>();
    if (!callback || !callback->ready.Get()) return E_OUTOFMEMORY;
    AUDIOCLIENT_ACTIVATION_PARAMS parameters{};
    parameters.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    // Exclude this worker and its descendants only. An ancestor PID could
    // also exclude unrelated apps; the remote protocol never supplies a PID.
    parameters.ProcessLoopbackParams.TargetProcessId = GetCurrentProcessId();
    parameters.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE;
    PROPVARIANT property{};
    property.vt = VT_BLOB;
    property.blob.cbSize = sizeof(parameters);
    property.blob.pBlobData = reinterpret_cast<BYTE*>(&parameters);
    ComPtr<IActivateAudioInterfaceAsyncOperation> operation;
    const auto result = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
        __uuidof(IAudioClient), &property, callback.Get(), &operation);
    if (FAILED(result)) return result;
    const HANDLE events[]{stop_.Get(), callback->ready.Get()};
    if (WaitForMultipleObjects(2, events, FALSE, 2000) != WAIT_OBJECT_0 + 1) return HRESULT_FROM_WIN32(ERROR_TIMEOUT);
    if (FAILED(callback->result)) return callback->result;
    client = callback->client;
    return S_OK;
  }
  static HRESULT DefaultRender(ComPtr<IMMDeviceEnumerator>& enumerator, ComPtr<IMMDevice>& device, std::wstring& id) {
    if (!enumerator) {
      const auto result = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator));
      if (FAILED(result)) return result;
    }
    auto result = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device);
    if (FAILED(result)) return result;
    LPWSTR raw = nullptr;
    result = device->GetId(&raw);
    if (SUCCEEDED(result) && raw) id = raw;
    CoTaskMemFree(raw);
    return result;
  }
  void Samples(const int16_t* data, size_t count, bool silent) {
    for (size_t i = 0; i < count; ++i) {
      partial_[partialSize_++] = silent ? 0 : data[i];
      if (partialSize_ == kSamples) {
        ++captured_;
        if (Audible(partial_.data(), partial_.size())) ++audible_;
        queue_.Push(partial_);
        partial_ = {}; partialSize_ = 0;
      }
    }
  }
  HRESULT RunDevice(bool fallback = false) {
    ComPtr<IAudioClient> client;
    ComPtr<IMMDeviceEnumerator> enumerator;
    std::wstring endpointId;
    const bool process = !forceEndpoint_ && !fallback && SUCCEEDED(ProcessClient(client));
    if (Stopping()) return S_OK;
    if (!process) {
      ComPtr<IMMDevice> device;
      auto result = DefaultRender(enumerator, device, endpointId);
      if (FAILED(result)) return result;
      result = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &client);
      if (FAILED(result)) return result;
    }
    // Only render-loopback interfaces are activated; no eCapture enumeration or
    // microphone interface exists on either the preferred or fallback path.
    WAVEFORMATEX format{};
    format.wFormatTag = WAVE_FORMAT_PCM;
    format.nChannels = 1; format.nSamplesPerSec = 48000; format.wBitsPerSample = 16;
    format.nBlockAlign = 2; format.nAvgBytesPerSec = 96000;
    auto result = client->Initialize(AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK |
        AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
        0, 0, &format, nullptr);
    if (FAILED(result)) return process ? RunDevice(true) : result;
    Event samples;
    if (!samples.Get()) return E_OUTOFMEMORY;
    result = client->SetEventHandle(samples.Get());
    if (FAILED(result)) return result;
    ComPtr<IAudioCaptureClient> capture;
    result = client->GetService(IID_PPV_ARGS(&capture));
    if (FAILED(result)) return result;
    result = client->Start();
    if (FAILED(result)) return result;
    State("running", "none", process ? "process" : "endpoint");
    const HANDLE events[]{stop_.Get(), samples.Get()};
    auto nextDeviceCheck = std::chrono::steady_clock::now();
    while (!Stopping()) {
      const auto wait = WaitForMultipleObjects(2, events, FALSE, 100);
      if (wait == WAIT_OBJECT_0) break;
      if (wait == WAIT_FAILED) { result = HRESULT_FROM_WIN32(GetLastError()); break; }
      // Bound one drain so an overactive endpoint cannot starve stop handling.
      for (int packet = 0; packet < 64 && !Stopping(); ++packet) {
        UINT32 count = 0;
        result = capture->GetNextPacketSize(&count);
        if (FAILED(result) || count == 0) break;
        BYTE* data = nullptr; DWORD flags = 0;
        result = capture->GetBuffer(&data, &count, &flags, nullptr, nullptr);
        if (FAILED(result)) break;
        const bool silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;
        if ((data || silent) && count <= 48000) Samples(reinterpret_cast<const int16_t*>(data), count, silent);
        else result = E_UNEXPECTED;
        const auto released = capture->ReleaseBuffer(count);
        if (FAILED(released)) result = released;
        if (FAILED(result)) break;
      }
      if (FAILED(result)) break;
      if (!process && std::chrono::steady_clock::now() >= nextDeviceCheck) {
        nextDeviceCheck = std::chrono::steady_clock::now() + std::chrono::milliseconds(500);
        ComPtr<IMMDevice> current;
        std::wstring currentId;
        result = DefaultRender(enumerator, current, currentId);
        if (FAILED(result)) break;
        if (currentId != endpointId) { result = S_FALSE; break; }
      }
    }
    client->Stop();
    if (FAILED(result) && !process && !Stopping()) {
      // Invalidation can arrive before the regular default-route check.
      // A real route change is a reopen, not a consumed failure retry.
      ComPtr<IMMDevice> current;
      std::wstring currentId;
      if (SUCCEEDED(DefaultRender(enumerator, current, currentId)) && currentId != endpointId) result = S_FALSE;
    }
    partial_ = {}; partialSize_ = 0; queue_.Clear();
    return result;
  }
  void Run() noexcept {
    const auto initialized = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(initialized)) { State("failed", "audio_com_initialize_failed"); return; }
    try {
      unsigned failures = 0;
      while (!Stopping()) {
        State("starting", "none");
        const auto result = RunDevice();
        if (Stopping()) break;
        if (result == S_FALSE) continue;  // Expected default-render route change.
        if (++failures > 3) { State("failed", "audio_capture_failed"); break; }
        State("starting", "audio_capture_retry");
        if (WaitForSingleObject(stop_.Get(), 250 * failures) != WAIT_TIMEOUT) break;
      }
    } catch (...) { State("failed", "audio_capture_failed"); }
    CoUninitialize();
  }
 public:
  explicit Capture(bool forceEndpoint = false) : forceEndpoint_(forceEndpoint) {}
  ~Capture() { Stop(); }
  bool Start() {
    if (!stop_.Get() || thread_.joinable()) return false;
    State("starting", "none");
    try { thread_ = std::thread([this] { Run(); }); return true; }
    catch (...) { State("failed", "audio_thread_failed"); return false; }
  }
  Frame Pop() { return queue_.Pop(); }
  void RequestStop() { if (stop_.Get()) SetEvent(stop_.Get()); }
  void Stop() {
    RequestStop();
    if (thread_.joinable()) thread_.join();
    queue_.Clear();
  }
  CaptureStats Stats() const {
    std::lock_guard<std::mutex> lock(stateMutex_);
    const auto counts = ReadFrameCounts(captured_, audible_);
    return {state_, error_, mode_, counts.total, counts.audible, queue_.dropped.load(), queue_.underflows.load()};
  }
};
}  // namespace nexting::audio
