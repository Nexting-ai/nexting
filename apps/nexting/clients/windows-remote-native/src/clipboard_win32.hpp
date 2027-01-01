#pragma once
// Win32 clipboard watcher/writer for host clipboard sync. One message-only
// window on a dedicated thread owns AddClipboardFormatListener, every read and
// every write, so a slow clipboard owner never blocks the worker's main loop.
// No clipboard content is logged; callers see content only to transfer it.
#include <objbase.h>
#include <wincodec.h>
#include <wrl/client.h>
#include <chrono>
#include <climits>
#include <iterator>
#include <deque>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <thread>
#include <vector>
#include "clipboard_protocol.hpp"
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "windowscodecs.lib")

namespace nexting::clipboard::win32 {
using Microsoft::WRL::ComPtr;

struct Snapshot {
  enum class Kind { Empty, Excluded, Content, TooLarge } kind = Kind::Empty;
  nexting::clipboard::Content content;  // Kind::Content
  std::string type;                     // Kind::TooLarge
  size_t byteCount = 0;                 // Kind::TooLarge
};
struct WriteResult { std::string changeId; size_t byteCount = 0; bool applied = false; const char* reason = "write_failed"; };

constexpr UINT kWriteMessage = WM_APP + 41;
constexpr UINT kStopMessage = WM_APP + 42;
constexpr size_t kMaxPendingWrites = 4;
/// Bounds WIC work for DIB<->PNG conversion (64 MiB of 32-bit pixels).
constexpr uint64_t kMaxPixels = 16777216;

inline UINT PngFormat() { static const UINT format = RegisterClipboardFormatW(L"PNG"); return format; }
inline bool PngSignature(const uint8_t* data, size_t size) {
  static constexpr uint8_t signature[8] = {0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a};
  return size >= 8 && std::memcmp(data, signature, 8) == 0;
}

/// Password managers and private apps opt out with these formats; such content
/// is never read or sent. Requires the clipboard to be open.
inline bool ExcludedFromMonitoring() {
  static const UINT exclude = RegisterClipboardFormatW(L"ExcludeClipboardContentFromMonitorProcessing");
  static const UINT viewerIgnore = RegisterClipboardFormatW(L"Clipboard Viewer Ignore");
  static const UINT history = RegisterClipboardFormatW(L"CanIncludeInClipboardHistory");
  if ((exclude && IsClipboardFormatAvailable(exclude)) || (viewerIgnore && IsClipboardFormatAvailable(viewerIgnore))) return true;
  if (!history || !IsClipboardFormatAvailable(history)) return false;
  HANDLE handle = GetClipboardData(history);
  if (!handle) return true;  // Present but unreadable: fail closed.
  const auto* value = static_cast<const DWORD*>(GlobalLock(handle));
  if (!value) return true;
  const bool denied = GlobalSize(handle) < sizeof(DWORD) || *value == 0;
  GlobalUnlock(handle);
  return denied;
}

inline bool OpenWithRetry(HWND owner) {
  for (int attempt = 0; attempt < 10; ++attempt) {
    if (OpenClipboard(owner)) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  return false;
}
struct ClipboardCloser { ~ClipboardCloser() { CloseClipboard(); } };

inline Snapshot TooLarge(const char* type, size_t byteCount) {
  Snapshot snapshot;
  snapshot.kind = Snapshot::Kind::TooLarge;
  snapshot.type = type;
  snapshot.byteCount = byteCount;
  return snapshot;
}
inline Snapshot WithContent(const char* type, Bytes data) {
  Snapshot snapshot;
  if (data.empty()) return snapshot;
  snapshot.kind = Snapshot::Kind::Content;
  snapshot.content = Content::Make(type, std::move(data));
  return snapshot;
}

inline Snapshot ReadText() {
  HANDLE handle = GetClipboardData(CF_UNICODETEXT);
  if (!handle) return {};
  const auto* wide = static_cast<const wchar_t*>(GlobalLock(handle));
  if (!wide) return {};
  const size_t capacity = GlobalSize(handle) / sizeof(wchar_t);
  size_t length = 0;
  while (length < capacity && wide[length] != L'\0') ++length;
  Snapshot snapshot;
  if (length > 0 && length <= static_cast<size_t>(INT_MAX)) {
    const int units = static_cast<int>(length);
    const int needed = WideCharToMultiByte(CP_UTF8, 0, wide, units, nullptr, 0, nullptr, nullptr);
    if (needed > 0 && static_cast<size_t>(needed) > kMaxTextBytes) snapshot = TooLarge(kTextType, static_cast<size_t>(needed));
    else if (needed > 0) {
      Bytes utf8(static_cast<size_t>(needed));
      if (WideCharToMultiByte(CP_UTF8, 0, wide, units, reinterpret_cast<char*>(utf8.data()), needed, nullptr, nullptr) == needed) {
        snapshot = WithContent(kTextType, std::move(utf8));
      }
    }
  } else if (length > static_cast<size_t>(INT_MAX)) snapshot = TooLarge(kTextType, length);
  GlobalUnlock(handle);
  return snapshot;
}

inline Snapshot ReadPng() {
  HANDLE handle = GetClipboardData(PngFormat());
  if (!handle) return {};
  const size_t size = GlobalSize(handle);
  if (size > kMaxImageBytes) return TooLarge(kPngType, size);
  const auto* data = static_cast<const uint8_t*>(GlobalLock(handle));
  if (!data) return {};
  Snapshot snapshot;
  if (PngSignature(data, size)) snapshot = WithContent(kPngType, Bytes(data, data + size));
  GlobalUnlock(handle);
  return snapshot;
}

/// CF_BITMAP (synthesized by Windows from DIB formats) re-encoded as opaque PNG.
inline Snapshot ReadBitmapAsPng() {
  auto bitmapHandle = static_cast<HBITMAP>(GetClipboardData(CF_BITMAP));
  if (!bitmapHandle) return {};
  ComPtr<IWICImagingFactory> factory;
  if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory)))) return {};
  ComPtr<IWICBitmap> bitmap;
  if (FAILED(factory->CreateBitmapFromHBITMAP(bitmapHandle, nullptr, WICBitmapIgnoreAlpha, &bitmap))) return {};
  UINT width = 0, height = 0;
  if (FAILED(bitmap->GetSize(&width, &height)) || width == 0 || height == 0) return {};
  if (static_cast<uint64_t>(width) * height > kMaxPixels) return TooLarge(kPngType, static_cast<size_t>(static_cast<uint64_t>(width) * height * 3));
  ComPtr<IStream> stream;
  if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &stream))) return {};
  ComPtr<IWICBitmapEncoder> encoder;
  ComPtr<IWICBitmapFrameEncode> frame;
  ComPtr<IPropertyBag2> properties;
  ComPtr<IWICFormatConverter> converter;
  WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
  if (FAILED(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder)) ||
      FAILED(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache)) ||
      FAILED(encoder->CreateNewFrame(&frame, &properties)) ||
      FAILED(frame->Initialize(properties.Get())) ||
      FAILED(frame->SetSize(width, height)) ||
      FAILED(frame->SetPixelFormat(&format)) ||
      FAILED(factory->CreateFormatConverter(&converter)) ||
      FAILED(converter->Initialize(bitmap.Get(), format, WICBitmapDitherTypeNone, nullptr, 0.0, WICBitmapPaletteTypeCustom)) ||
      FAILED(frame->WriteSource(converter.Get(), nullptr)) ||
      FAILED(frame->Commit()) || FAILED(encoder->Commit())) return {};
  STATSTG stat{};
  HGLOBAL global = nullptr;
  if (FAILED(stream->Stat(&stat, STATFLAG_NONAME)) || FAILED(GetHGlobalFromStream(stream.Get(), &global))) return {};
  const uint64_t size = stat.cbSize.QuadPart;
  if (size > kMaxImageBytes) return TooLarge(kPngType, static_cast<size_t>(size));
  const auto* data = static_cast<const uint8_t*>(GlobalLock(global));
  if (!data) return {};
  Bytes png(data, data + static_cast<size_t>(size));
  GlobalUnlock(global);
  return WithContent(kPngType, std::move(png));
}

/// Text wins over images when both are present (e.g. spreadsheet cells).
inline Snapshot ReadClipboard(HWND owner) {
  if (!OpenWithRetry(owner)) return {};
  ClipboardCloser closer;
  if (ExcludedFromMonitoring()) { Snapshot excluded; excluded.kind = Snapshot::Kind::Excluded; return excluded; }
  if (IsClipboardFormatAvailable(CF_UNICODETEXT)) return ReadText();
  if (PngFormat() && IsClipboardFormatAvailable(PngFormat())) return ReadPng();
  if (IsClipboardFormatAvailable(CF_BITMAP) || IsClipboardFormatAvailable(CF_DIB) || IsClipboardFormatAvailable(CF_DIBV5)) return ReadBitmapAsPng();
  return {};
}

inline HGLOBAL CopyToGlobal(const void* data, size_t size) {
  HGLOBAL global = GlobalAlloc(GMEM_MOVEABLE, size);
  if (!global) return nullptr;
  void* target = GlobalLock(global);
  if (!target) { GlobalFree(global); return nullptr; }
  std::memcpy(target, data, size);
  GlobalUnlock(global);
  return global;
}
inline bool SetGlobal(UINT format, HGLOBAL global) {
  if (!global) return false;
  if (SetClipboardData(format, global)) return true;  // The system now owns it.
  GlobalFree(global);
  return false;
}

/// Bottom-up 32-bit CF_DIB composited on white for apps that cannot read PNG.
inline HGLOBAL PngToDib(const Bytes& png) {
  ComPtr<IWICImagingFactory> factory;
  ComPtr<IWICStream> stream;
  ComPtr<IWICBitmapDecoder> decoder;
  ComPtr<IWICBitmapFrameDecode> frame;
  ComPtr<IWICFormatConverter> converter;
  if (png.size() > UINT_MAX ||
      FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory))) ||
      FAILED(factory->CreateStream(&stream)) ||
      FAILED(stream->InitializeFromMemory(const_cast<BYTE*>(png.data()), static_cast<DWORD>(png.size()))) ||
      FAILED(factory->CreateDecoderFromStream(stream.Get(), nullptr, WICDecodeMetadataCacheOnDemand, &decoder)) ||
      FAILED(decoder->GetFrame(0, &frame))) return nullptr;
  UINT width = 0, height = 0;
  if (FAILED(frame->GetSize(&width, &height)) || width == 0 || height == 0 ||
      static_cast<uint64_t>(width) * height > kMaxPixels || width > 65535 || height > 65535) return nullptr;
  if (FAILED(factory->CreateFormatConverter(&converter)) ||
      FAILED(converter->Initialize(frame.Get(), GUID_WICPixelFormat32bppPBGRA, WICBitmapDitherTypeNone, nullptr, 0.0, WICBitmapPaletteTypeCustom))) return nullptr;
  const UINT stride = width * 4;
  const size_t imageBytes = static_cast<size_t>(stride) * height;
  Bytes pixels(imageBytes);
  if (FAILED(converter->CopyPixels(nullptr, stride, static_cast<UINT>(imageBytes), pixels.data()))) return nullptr;
  HGLOBAL global = GlobalAlloc(GMEM_MOVEABLE, sizeof(BITMAPINFOHEADER) + imageBytes);
  if (!global) return nullptr;
  auto* target = static_cast<uint8_t*>(GlobalLock(global));
  if (!target) { GlobalFree(global); return nullptr; }
  BITMAPINFOHEADER header{};
  header.biSize = sizeof(BITMAPINFOHEADER);
  header.biWidth = static_cast<LONG>(width);
  header.biHeight = static_cast<LONG>(height);
  header.biPlanes = 1;
  header.biBitCount = 32;
  header.biCompression = BI_RGB;
  header.biSizeImage = static_cast<DWORD>(imageBytes);
  std::memcpy(target, &header, sizeof(header));
  uint8_t* rows = target + sizeof(header);
  for (UINT y = 0; y < height; ++y) {
    const uint8_t* source = pixels.data() + static_cast<size_t>(height - 1 - y) * stride;
    uint8_t* destination = rows + static_cast<size_t>(y) * stride;
    for (UINT x = 0; x < width; ++x) {
      const uint8_t alpha = source[x * 4 + 3];
      for (UINT channel = 0; channel < 3; ++channel) {
        destination[x * 4 + channel] = static_cast<uint8_t>(std::min(255, source[x * 4 + channel] + (255 - alpha)));
      }
      destination[x * 4 + 3] = 255;
    }
  }
  GlobalUnlock(global);
  return global;
}

inline WriteResult WriteClipboard(HWND owner, const std::string& changeId, const Content& content) {
  WriteResult result{changeId, content.data.size(), false, "write_failed"};
  if (content.type == kPngType && !PngSignature(content.data.data(), content.data.size())) { result.reason = "unsupported_type"; return result; }
  if (content.type != kPngType && content.type != kTextType) { result.reason = "unsupported_type"; return result; }
  std::vector<wchar_t> wide;
  if (content.type == kTextType) {
    if (content.data.size() > static_cast<size_t>(INT_MAX)) return result;
    const auto* utf8 = reinterpret_cast<const char*>(content.data.data());
    const int size = static_cast<int>(content.data.size());
    const int units = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, size, nullptr, 0);
    if (units <= 0) return result;
    wide.resize(static_cast<size_t>(units) + 1, L'\0');
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, size, wide.data(), units) != units) return result;
  }
  // Decode before opening the clipboard so other applications are not blocked by WIC.
  HGLOBAL dib = content.type == kPngType ? PngToDib(content.data) : nullptr;
  if (!OpenWithRetry(owner)) { if (dib) GlobalFree(dib); return result; }
  ClipboardCloser closer;
  if (!EmptyClipboard()) { if (dib) GlobalFree(dib); return result; }
  if (content.type == kTextType) {
    result.applied = SetGlobal(CF_UNICODETEXT, CopyToGlobal(wide.data(), wide.size() * sizeof(wchar_t)));
  } else {
    result.applied = PngFormat() && SetGlobal(PngFormat(), CopyToGlobal(content.data.data(), content.data.size()));
    if (dib) { if (result.applied) (void)SetGlobal(CF_DIB, dib); else GlobalFree(dib); }
  }
  if (result.applied) result.reason = "";
  return result;
}

/// Owns the listener thread. Reads happen only while a clipboard-scoped
/// session exists; the latest observed change wins.
class Watcher {
  struct Shared {
    std::mutex mutex;
    std::optional<Snapshot> baseline;
    std::optional<Snapshot> latest;
    std::deque<std::pair<std::string, Content>> writes;
    std::deque<WriteResult> results;
  };
  std::shared_ptr<Shared> shared_ = std::make_shared<Shared>();
  std::thread thread_;
  std::shared_future<void> finished_;
  HWND window_ = nullptr;

  static LRESULT CALLBACK Procedure(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    auto* shared = reinterpret_cast<Shared*>(GetWindowLongPtrW(window, GWLP_USERDATA));
    if (shared && message == WM_CLIPBOARDUPDATE) {
      auto snapshot = ReadClipboard(window);
      std::lock_guard<std::mutex> lock(shared->mutex);
      shared->latest = std::move(snapshot);
      return 0;
    }
    if (shared && message == kWriteMessage) {
      for (;;) {
        std::pair<std::string, Content> request;
        {
          std::lock_guard<std::mutex> lock(shared->mutex);
          if (shared->writes.empty()) break;
          request = std::move(shared->writes.front());
          shared->writes.pop_front();
        }
        auto result = WriteClipboard(window, request.first, request.second);
        std::lock_guard<std::mutex> lock(shared->mutex);
        shared->results.push_back(std::move(result));
      }
      return 0;
    }
    if (message == kStopMessage) { PostQuitMessage(0); return 0; }
    return DefWindowProcW(window, message, wParam, lParam);
  }

  static void Run(std::shared_ptr<Shared> shared, std::promise<HWND> ready, std::promise<void> finished) {
    struct Finish { std::promise<void>* done; ~Finish() { done->set_value(); } } finish{&finished};
    const HRESULT com = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    const HINSTANCE instance = GetModuleHandleW(nullptr);
    WNDCLASSEXW windowClass{};
    windowClass.cbSize = sizeof(windowClass);
    windowClass.lpfnWndProc = Procedure;
    windowClass.hInstance = instance;
    windowClass.lpszClassName = L"NextingRemoteClipboard";
    RegisterClassExW(&windowClass);  // ERROR_CLASS_ALREADY_EXISTS is fine.
    HWND window = CreateWindowExW(0, windowClass.lpszClassName, L"", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, instance, nullptr);
    if (!window) {
      ready.set_value(nullptr);
      if (SUCCEEDED(com)) CoUninitialize();
      return;
    }
    // Baseline before listening: connecting never pushes old clipboard content.
    auto baseline = ReadClipboard(window);
    { std::lock_guard<std::mutex> lock(shared->mutex); shared->baseline = std::move(baseline); }
    SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(shared.get()));
    if (!AddClipboardFormatListener(window)) {
      DestroyWindow(window);
      ready.set_value(nullptr);
      if (SUCCEEDED(com)) CoUninitialize();
      return;
    }
    ready.set_value(window);
    MSG message{};
    while (GetMessageW(&message, nullptr, 0, 0) > 0) {
      TranslateMessage(&message);
      DispatchMessageW(&message);
    }
    RemoveClipboardFormatListener(window);
    SetWindowLongPtrW(window, GWLP_USERDATA, 0);
    DestroyWindow(window);
    if (SUCCEEDED(com)) CoUninitialize();
  }

 public:
  Watcher() = default;
  Watcher(const Watcher&) = delete;
  Watcher& operator=(const Watcher&) = delete;
  ~Watcher() { Stop(); }

  /// Starts listening; returns the baseline digest (if any) via `baseline`.
  bool Start(std::optional<std::string>& baseline) {
    std::promise<HWND> ready;
    std::promise<void> finished;
    auto future = ready.get_future();
    finished_ = finished.get_future().share();
    try { thread_ = std::thread(Run, shared_, std::move(ready), std::move(finished)); } catch (...) { return false; }
    if (future.wait_for(std::chrono::seconds(3)) != std::future_status::ready) { thread_.detach(); return false; }
    window_ = future.get();
    if (!window_) { thread_.join(); return false; }
    std::lock_guard<std::mutex> lock(shared_->mutex);
    if (shared_->baseline && shared_->baseline->kind == Snapshot::Kind::Content) baseline = shared_->baseline->content.sha256;
    shared_->baseline.reset();
    return true;
  }
  std::optional<Snapshot> TakeChange() {
    std::lock_guard<std::mutex> lock(shared_->mutex);
    auto latest = std::move(shared_->latest);
    shared_->latest.reset();
    return latest;
  }
  bool Write(std::string changeId, Content content) {
    if (!window_) return false;
    {
      std::lock_guard<std::mutex> lock(shared_->mutex);
      if (shared_->writes.size() >= kMaxPendingWrites) return false;
      shared_->writes.emplace_back(std::move(changeId), std::move(content));
    }
    return PostMessageW(window_, kWriteMessage, 0, 0) != FALSE;
  }
  std::vector<WriteResult> TakeResults() {
    std::lock_guard<std::mutex> lock(shared_->mutex);
    std::vector<WriteResult> results(std::make_move_iterator(shared_->results.begin()), std::make_move_iterator(shared_->results.end()));
    shared_->results.clear();
    return results;
  }
  /// A clipboard owner stuck in delayed rendering cannot hold worker teardown:
  /// after a bounded wait the thread is detached (it only holds shared state).
  void Stop() {
    if (!thread_.joinable()) return;
    if (window_) PostMessageW(window_, kStopMessage, 0, 0);
    window_ = nullptr;
    if (finished_.valid() && finished_.wait_for(std::chrono::seconds(1)) == std::future_status::ready) thread_.join();
    else thread_.detach();
  }
};
}  // namespace nexting::clipboard::win32
