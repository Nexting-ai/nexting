#pragma once
#include "clipboard_win32.hpp"
#include <array>

namespace nexting::wallpaper {
constexpr auto kLabel = "wallpaper-v1";

struct WallpaperSource {
  std::wstring path;
  std::string version;
};

inline WallpaperSource CurrentSource() {
  std::array<wchar_t, MAX_PATH> path{};
  if (!SystemParametersInfoW(SPI_GETDESKWALLPAPER, static_cast<UINT>(path.size()), path.data(), 0) ||
      !path[0] || path[1] != L':') return {};
  const wchar_t root[] = { path[0], L':', L'\\', L'\0' };
  if (GetDriveTypeW(root) != DRIVE_FIXED) return {};
  WIN32_FILE_ATTRIBUTE_DATA attributes{};
  if (!GetFileAttributesExW(path.data(), GetFileExInfoStandard, &attributes) ||
      attributes.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY ||
      attributes.nFileSizeHigh || attributes.nFileSizeLow > 64 * 1024 * 1024) return {};
  const std::wstring source(path.data());
  const std::wstring metadata = source + L"|" + std::to_wstring(attributes.nFileSizeLow) + L"|" +
      std::to_wstring(attributes.ftLastWriteTime.dwHighDateTime) + L"|" +
      std::to_wstring(attributes.ftLastWriteTime.dwLowDateTime);
  const auto version = clipboard::Sha256Hex(reinterpret_cast<const uint8_t*>(metadata.data()), metadata.size() * sizeof(wchar_t));
  return { source, version };
}

inline std::vector<std::string> ReadFrames(const std::string& known) {
  using Microsoft::WRL::ComPtr;
  const auto [source, version] = CurrentSource();
  if (version.empty() || known == version) return {};

  const auto apartment = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(apartment) && apartment != RPC_E_CHANGED_MODE) return {};
  struct Apartment { HRESULT result; ~Apartment() { if (SUCCEEDED(result)) CoUninitialize(); } } cleanup{apartment};
  ComPtr<IWICImagingFactory> factory;
  ComPtr<IWICBitmapDecoder> decoder;
  ComPtr<IWICBitmapFrameDecode> image;
  ComPtr<IWICBitmapScaler> scaler;
  ComPtr<IWICFormatConverter> converter;
  if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory))) ||
      FAILED(factory->CreateDecoderFromFilename(source.c_str(), nullptr, GENERIC_READ, WICDecodeMetadataCacheOnDemand, &decoder)) ||
      FAILED(decoder->GetFrame(0, &image))) return {};
  UINT width = 0, height = 0;
  if (FAILED(image->GetSize(&width, &height)) || !width || !height ||
      static_cast<uint64_t>(width) * height > 64'000'000) return {};
  const auto longest = (std::max)(width, height);
  const UINT target = (std::min)(longest, 640u);
  width = (std::max)(1u, static_cast<UINT>(static_cast<uint64_t>(width) * target / longest));
  height = (std::max)(1u, static_cast<UINT>(static_cast<uint64_t>(height) * target / longest));
  WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
  if (FAILED(factory->CreateBitmapScaler(&scaler)) ||
      FAILED(scaler->Initialize(image.Get(), width, height, WICBitmapInterpolationModeFant)) ||
      FAILED(factory->CreateFormatConverter(&converter)) ||
      FAILED(converter->Initialize(scaler.Get(), format, WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom))) return {};

  ComPtr<IStream> stream;
  ComPtr<IWICBitmapEncoder> encoder;
  ComPtr<IWICBitmapFrameEncode> frame;
  ComPtr<IPropertyBag2> properties;
  if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &stream)) ||
      FAILED(factory->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &encoder)) ||
      FAILED(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache)) ||
      FAILED(encoder->CreateNewFrame(&frame, &properties))) return {};
  wchar_t qualityName[] = L"ImageQuality";
  PROPBAG2 option{};
  option.pstrName = qualityName;
  VARIANT quality{};
  quality.vt = VT_R4;
  quality.fltVal = 0.6f;
  if (FAILED(properties->Write(1, &option, &quality)) ||
      FAILED(frame->Initialize(properties.Get())) ||
      FAILED(frame->SetSize(width, height)) ||
      FAILED(frame->SetPixelFormat(&format)) ||
      !IsEqualGUID(format, GUID_WICPixelFormat24bppBGR) ||
      FAILED(frame->WriteSource(converter.Get(), nullptr)) ||
      FAILED(frame->Commit()) || FAILED(encoder->Commit())) return {};

  if (CurrentSource().version != version) return {};
  STATSTG stat{};
  if (FAILED(stream->Stat(&stat, STATFLAG_NONAME)) || stat.cbSize.QuadPart < 3 || stat.cbSize.QuadPart > 96'000) return {};
  std::vector<uint8_t> jpeg(static_cast<size_t>(stat.cbSize.QuadPart));
  ULONG read = 0;
  if (FAILED(stream->Seek({}, STREAM_SEEK_SET, nullptr)) ||
      FAILED(stream->Read(jpeg.data(), static_cast<ULONG>(jpeg.size()), &read)) || read != jpeg.size()) return {};
  constexpr size_t chunk = 16'384;
  const auto total = (jpeg.size() + chunk - 1) / chunk;
  std::vector<std::string> frames;
  for (size_t offset = 0; offset < jpeg.size(); offset += chunk) {
    frames.push_back(nlohmann::json{{"version", version}, {"index", offset / chunk}, {"total", total},
        {"bytes", clipboard::Base64Encode(jpeg.data() + offset, (std::min)(chunk, jpeg.size() - offset))}}.dump());
  }
  return frames;
}
}
