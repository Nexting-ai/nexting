#pragma once

// Win32 Windows Audio (WASAPI / IMMDeviceEnumerator / IAudioSessionManager2 /
// IPolicyConfig) temporary default-input switcher, busy-mic guard, symlink-safe
// atomic backup/config persistence, and PID-reuse-safe startup crash recovery.

#ifdef _WIN32

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <audiopolicy.h>
#include <functiondiscoverykeys_devpkey.h>
#include <mmdeviceapi.h>
#include <mmreg.h>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cwctype>
#include <optional>
#include <string>
#include <vector>

#include "json.hpp"
#include "virtual_mic_feeder.hpp"
#include "virtual_mic_protocol.hpp"

namespace nexting::virtual_mic {

namespace detail {

// Undocumented stable Windows 10/11 IPolicyConfig COM interface.
static constexpr CLSID kClsidPolicyConfigClient = {
    0x870af99cu,
    0x171du,
    0x4f9eu,
    {0xafu, 0x0du, 0xe6u, 0x3du, 0xf4u, 0x0cu, 0x2bu, 0xc9u}};
static constexpr IID kIidPolicyConfig = {
    0xf8679f50u,
    0x850au,
    0x41cfu,
    {0x9cu, 0x72u, 0x43u, 0x0fu, 0x29u, 0x02u, 0x90u, 0xc8u}};
// Inline PKEY_Device_FriendlyName & PKEY_Device_HardwareIds avoid INITGUID
// collisions in the single-translation-unit worker (main.cpp).
static constexpr PROPERTYKEY kPkeyDeviceInterfaceFriendlyName = {
    {0x026e516eu,
     0xb814u,
     0x414bu,
     {0x83u, 0xcdu, 0x85u, 0x6du, 0x6fu, 0xefu, 0x48u, 0x22u}},
    2};
static constexpr PROPERTYKEY kPkeyDeviceFriendlyName = {
    {0xa45c254eu,
     0xdf1cu,
     0x4efdu,
     {0x80u, 0x20u, 0x67u, 0xd1u, 0x46u, 0xa8u, 0x50u, 0xe0u}},
    14};
static constexpr PROPERTYKEY kPkeyDeviceHardwareIds = {
    {0xa45c254eu,
     0xdf1cu,
     0x4efdu,
     {0x80u, 0x20u, 0x67u, 0xd1u, 0x46u, 0xa8u, 0x50u, 0xe0u}},
    3};

struct IPolicyConfigMinimal : public IUnknown {
  virtual HRESULT STDMETHODCALLTYPE GetMixFormat(PCWSTR, WAVEFORMATEX **) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetDeviceFormat(PCWSTR, INT,
                                                    WAVEFORMATEX **) = 0;
  virtual HRESULT STDMETHODCALLTYPE ResetDeviceFormat(PCWSTR) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetDeviceFormat(PCWSTR, WAVEFORMATEX *,
                                                    WAVEFORMATEX *) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetProcessingPeriod(PCWSTR, INT, PINT64,
                                                        PINT64) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetProcessingPeriod(PCWSTR, PINT64) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetShareMode(PCWSTR, void *) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetShareMode(PCWSTR, void *) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetPropertyValue(PCWSTR,
                                                     const PROPERTYKEY &,
                                                     PROPVARIANT *) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetPropertyValue(PCWSTR,
                                                     const PROPERTYKEY &,
                                                     PROPVARIANT *) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetDefaultEndpoint(PCWSTR wszDeviceId,
                                                       ERole eRole) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetEndpointVisibility(PCWSTR, INT) = 0;
};

struct ScopedCom {
  bool uninit = false;
  ScopedCom() {
    const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    uninit = (hr == S_OK || hr == S_FALSE);
  }
  ~ScopedCom() {
    if (uninit)
      CoUninitialize();
  }
};

inline std::string WideToUtf8(const std::wstring &value) {
  if (value.empty())
    return {};
  const int needed = WideCharToMultiByte(CP_UTF8, 0, value.data(),
                                         static_cast<int>(value.size()),
                                         nullptr, 0, nullptr, nullptr);
  if (needed <= 0)
    return {};
  std::string out(static_cast<size_t>(needed), '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                      out.data(), needed, nullptr, nullptr);
  return out;
}

inline std::wstring Utf8ToWide(const std::string &value) {
  if (value.empty())
    return {};
  const int needed = MultiByteToWideChar(
      CP_UTF8, 0, value.data(), static_cast<int>(value.size()), nullptr, 0);
  if (needed <= 0)
    return {};
  std::wstring out(static_cast<size_t>(needed), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                      out.data(), needed);
  return out;
}

inline bool ContainsIgnoreCase(const std::wstring &haystack,
                               const std::wstring &needle) {
  if (needle.empty() || haystack.size() < needle.size())
    return false;
  for (size_t i = 0; i + needle.size() <= haystack.size(); ++i) {
    bool match = true;
    for (size_t j = 0; j < needle.size(); ++j) {
      if (std::towlower(haystack[i + j]) != std::towlower(needle[j])) {
        match = false;
        break;
      }
    }
    if (match)
      return true;
  }
  return false;
}

inline uint64_t FileTimeToU64(const FILETIME &ft) {
  return (static_cast<uint64_t>(ft.dwHighDateTime) << 32) |
         static_cast<uint64_t>(ft.dwLowDateTime);
}

inline uint64_t CurrentProcessCreateTime100ns() {
  FILETIME create{}, exit{}, kernel{}, user{};
  if (!GetProcessTimes(GetCurrentProcess(), &create, &exit, &kernel, &user))
    return 0ULL;
  return FileTimeToU64(create);
}

inline bool IsRecordedProcessAlive(uint32_t pid,
                                   uint64_t recordedCreateTime100ns) {
  if (pid == 0u)
    return false;
  if (pid == GetCurrentProcessId())
    return true;
  HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!proc)
    return false;
  DWORD exitCode = 0;
  bool alive = GetExitCodeProcess(proc, &exitCode) && exitCode == STILL_ACTIVE;
  if (alive && recordedCreateTime100ns != 0ULL) {
    FILETIME create{}, exit{}, kernel{}, user{};
    if (GetProcessTimes(proc, &create, &exit, &kernel, &user)) {
      if (FileTimeToU64(create) != recordedCreateTime100ns) {
        alive = false; // PID was recycled by an unrelated process.
      }
    }
  }
  CloseHandle(proc);
  return alive;
}

inline bool IsDirectorySafeNoReparse(const std::wstring &dir) {
  const DWORD attrs = GetFileAttributesW(dir.c_str());
  if (attrs == INVALID_FILE_ATTRIBUTES)
    return false;
  if ((attrs & FILE_ATTRIBUTE_DIRECTORY) == 0u)
    return false;
  if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0u)
    return false;
  return true;
}

inline std::wstring EnsureRemoteHostStateDir() {
  wchar_t localAppData[MAX_PATH]{};
  const DWORD len =
      GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, MAX_PATH);
  if (len == 0u || len >= MAX_PATH)
    return {};
  const std::wstring base(localAppData, len);
  const std::wstring nextingDir = base + L"\\Nexting";
  const std::wstring stateDir = nextingDir + L"\\remote-host";
  (void)CreateDirectoryW(nextingDir.c_str(), nullptr);
  if (!IsDirectorySafeNoReparse(nextingDir))
    return {};
  (void)CreateDirectoryW(stateDir.c_str(), nullptr);
  if (!IsDirectorySafeNoReparse(stateDir))
    return {};
  return stateDir;
}

inline std::optional<std::string> ReadFileNoReparse(const std::wstring &path,
                                                    size_t maxBytes = 65536u) {
  if (path.empty())
    return std::nullopt;
  HANDLE h = CreateFileW(
      path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
      FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (h == INVALID_HANDLE_VALUE)
    return std::nullopt;
  BY_HANDLE_FILE_INFORMATION info{};
  if (!GetFileInformationByHandle(h, &info) ||
      (info.dwFileAttributes &
       (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) != 0u ||
      info.nFileSizeHigh != 0u || info.nFileSizeLow > maxBytes) {
    CloseHandle(h);
    return std::nullopt;
  }
  std::string out(info.nFileSizeLow, '\0');
  DWORD total = 0;
  while (total < info.nFileSizeLow) {
    DWORD chunk = 0;
    if (!ReadFile(h, out.data() + total, info.nFileSizeLow - total, &chunk,
                  nullptr) ||
        chunk == 0u) {
      CloseHandle(h);
      return std::nullopt;
    }
    total += chunk;
  }
  CloseHandle(h);
  return out;
}

inline bool WriteFileAtomicNoReparse(const std::wstring &dir,
                                     const std::wstring &fileName,
                                     const std::string &content) {
  if (dir.empty() || !IsDirectorySafeNoReparse(dir))
    return false;
  const std::wstring finalPath = dir + L"\\" + fileName;
  const DWORD existingAttrs = GetFileAttributesW(finalPath.c_str());
  if (existingAttrs != INVALID_FILE_ATTRIBUTES &&
      (existingAttrs &
       (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) != 0u) {
    return false;
  }
  static std::atomic<uint64_t> tempSeq{0};
  const uint64_t seq = tempSeq.fetch_add(1u, std::memory_order_relaxed);
  const std::wstring tmpPath =
      finalPath + L".tmp." + std::to_wstring(GetCurrentProcessId()) + L"." +
      std::to_wstring(GetTickCount64()) + L"." + std::to_wstring(seq);
  HANDLE h = CreateFileW(tmpPath.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
                         FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
                         nullptr);
  if (h == INVALID_HANDLE_VALUE)
    return false;
  BY_HANDLE_FILE_INFORMATION info{};
  if (!GetFileInformationByHandle(h, &info) ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u) {
    CloseHandle(h);
    DeleteFileW(tmpPath.c_str());
    return false;
  }
  DWORD written = 0;
  const BOOL ok =
      WriteFile(h, content.data(), static_cast<DWORD>(content.size()), &written,
                nullptr) &&
      written == content.size() && FlushFileBuffers(h);
  CloseHandle(h);
  if (!ok) {
    DeleteFileW(tmpPath.c_str());
    return false;
  }
  if (!MoveFileExW(tmpPath.c_str(), finalPath.c_str(),
                   MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
    DeleteFileW(tmpPath.c_str());
    return false;
  }
  return true;
}

inline void DeleteFileNoReparse(const std::wstring &path) {
  if (path.empty())
    return;
  const DWORD attrs = GetFileAttributesW(path.c_str());
  if (attrs == INVALID_FILE_ATTRIBUTES ||
      (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0u)
    return;
  (void)DeleteFileW(path.c_str());
}

inline std::wstring GetDeviceFriendlyName(IMMDevice *dev) {
  if (!dev)
    return {};
  IPropertyStore *props = nullptr;
  if (FAILED(dev->OpenPropertyStore(STGM_READ, &props)) || !props)
    return {};
  PROPVARIANT v{};
  PropVariantInit(&v);
  std::wstring name;
  if (SUCCEEDED(props->GetValue(kPkeyDeviceFriendlyName, &v)) &&
      v.vt == VT_LPWSTR && v.pwszVal) {
    name = v.pwszVal;
  }
  PropVariantClear(&v);
  props->Release();
  return name;
}

inline bool DeviceHasNextingHardwareIdOrName(IMMDevice *dev) {
  if (!dev)
    return false;
  IPropertyStore *props = nullptr;
  if (FAILED(dev->OpenPropertyStore(STGM_READ, &props)) || !props)
    return false;
  bool match = false;

  PROPVARIANT hw{};
  PropVariantInit(&hw);
  if (SUCCEEDED(props->GetValue(kPkeyDeviceHardwareIds, &hw))) {
    if (hw.vt == VT_LPWSTR && hw.pwszVal &&
        ContainsIgnoreCase(hw.pwszVal, NEXTING_MIC_HARDWARE_ID_W)) {
      match = true;
    } else if (hw.vt == (VT_VECTOR | VT_LPWSTR)) {
      for (ULONG i = 0; i < hw.calpwstr.cElems; ++i) {
        if (hw.calpwstr.pElems[i] &&
            ContainsIgnoreCase(hw.calpwstr.pElems[i],
                               NEXTING_MIC_HARDWARE_ID_W)) {
          match = true;
          break;
        }
      }
    }
  }
  PropVariantClear(&hw);

  if (!match) {
    for (const PROPERTYKEY key :
         {kPkeyDeviceInterfaceFriendlyName, kPkeyDeviceFriendlyName}) {
      PROPVARIANT friendly{};
      PropVariantInit(&friendly);
      if (SUCCEEDED(props->GetValue(key, &friendly)) &&
          friendly.vt == VT_LPWSTR && friendly.pwszVal) {
        if (ContainsIgnoreCase(friendly.pwszVal, NEXTING_MIC_FRIENDLY_NAME_W) ||
            ContainsIgnoreCase(friendly.pwszVal,
                               L"Nexting Virtual Microphone")) {
          match = true;
        }
      }
      PropVariantClear(&friendly);
      if (match)
        break;
    }
  }

  props->Release();
  return match;
}

inline std::string ReadDefaultCaptureId(IMMDeviceEnumerator *enumerator,
                                        ERole role,
                                        std::string *outName = nullptr) {
  if (!enumerator)
    return {};
  IMMDevice *dev = nullptr;
  if (FAILED(enumerator->GetDefaultAudioEndpoint(eCapture, role, &dev)) || !dev)
    return {};
  LPWSTR id = nullptr;
  std::string result;
  if (SUCCEEDED(dev->GetId(&id)) && id) {
    result = WideToUtf8(id);
    CoTaskMemFree(id);
  }
  if (outName)
    *outName = WideToUtf8(GetDeviceFriendlyName(dev));
  dev->Release();
  return result;
}

inline bool SetDefaultEndpointRole(IPolicyConfigMinimal *policy,
                                   const std::string &idUtf8, ERole role) {
  if (!policy || idUtf8.empty())
    return false;
  const std::wstring wide = Utf8ToWide(idUtf8);
  return SUCCEEDED(policy->SetDefaultEndpoint(wide.c_str(), role));
}

} // namespace detail

struct WindowsDefaultInputSnapshot {
  std::string nextingMicId;
  bool publicDevicePresent = false;
  DefaultInputRoleIds currentRoles;
  std::string defaultInputName;
  bool defaultInputIsNextingMic = false;
  bool defaultInputBusy = false;
};

inline bool ReadAutoSwitchConfig() {
  const std::wstring dir = detail::EnsureRemoteHostStateDir();
  if (dir.empty())
    return true;
  const auto text =
      detail::ReadFileNoReparse(dir + L"\\virtual-mic-config.json");
  if (!text.has_value())
    return true;
  const auto j = nlohmann::json::parse(*text, nullptr, false);
  if (j.is_discarded() || !j.is_object())
    return true;
  return j.value("autoSwitchDefaultInput", true);
}

inline bool WriteAutoSwitchConfig(bool enabled) {
  const std::wstring dir = detail::EnsureRemoteHostStateDir();
  if (dir.empty())
    return false;
  const nlohmann::json j = {{"version", 1},
                            {"autoSwitchDefaultInput", enabled}};
  return detail::WriteFileAtomicNoReparse(dir, L"virtual-mic-config.json",
                                          j.dump() + "\n");
}

inline std::optional<DefaultInputBackupRecord> ReadDefaultInputBackup() {
  const std::wstring dir = detail::EnsureRemoteHostStateDir();
  if (dir.empty())
    return std::nullopt;
  const auto text =
      detail::ReadFileNoReparse(dir + L"\\default-input-backup.json");
  if (!text.has_value())
    return std::nullopt;
  const auto j = nlohmann::json::parse(*text, nullptr, false);
  if (j.is_discarded())
    return std::nullopt;
  return DefaultInputBackupRecord::FromJson(j);
}

inline bool WriteDefaultInputBackup(const DefaultInputBackupRecord &record) {
  const std::wstring dir = detail::EnsureRemoteHostStateDir();
  if (dir.empty())
    return false;
  return detail::WriteFileAtomicNoReparse(dir, L"default-input-backup.json",
                                          record.ToJson().dump() + "\n");
}

inline void DeleteDefaultInputBackup() {
  const std::wstring dir = detail::EnsureRemoteHostStateDir();
  if (dir.empty())
    return;
  detail::DeleteFileNoReparse(dir + L"\\default-input-backup.json");
}

inline WindowsDefaultInputSnapshot QueryWindowsDefaultInputSnapshot() {
  detail::ScopedCom com;
  WindowsDefaultInputSnapshot snap{};
  IMMDeviceEnumerator *enumerator = nullptr;
  if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                              IID_PPV_ARGS(&enumerator))) ||
      !enumerator) {
    return snap;
  }

  // Locate Nexting Mic capture endpoint.
  IMMDeviceCollection *col = nullptr;
  if (SUCCEEDED(enumerator->EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE,
                                               &col)) &&
      col) {
    UINT count = 0;
    if (SUCCEEDED(col->GetCount(&count))) {
      for (UINT i = 0; i < count; ++i) {
        IMMDevice *dev = nullptr;
        if (SUCCEEDED(col->Item(i, &dev)) && dev) {
          if (detail::DeviceHasNextingHardwareIdOrName(dev)) {
            LPWSTR id = nullptr;
            if (SUCCEEDED(dev->GetId(&id)) && id) {
              snap.nextingMicId = detail::WideToUtf8(id);
              snap.publicDevicePresent = true;
              CoTaskMemFree(id);
            }
          }
          dev->Release();
          if (snap.publicDevicePresent)
            break;
        }
      }
    }
    col->Release();
  }

  snap.currentRoles.consoleId = detail::ReadDefaultCaptureId(
      enumerator, eConsole, &snap.defaultInputName);
  snap.currentRoles.multimediaId =
      detail::ReadDefaultCaptureId(enumerator, eMultimedia);
  snap.currentRoles.communicationsId =
      detail::ReadDefaultCaptureId(enumerator, eCommunications);
  snap.defaultInputIsNextingMic =
      snap.publicDevicePresent && !snap.nextingMicId.empty() &&
      snap.currentRoles.consoleId == snap.nextingMicId;

  // Busy-mic guard: check if the current default capture endpoint has any
  // active WASAPI recording session (AudioSessionStateActive).
  if (!snap.defaultInputIsNextingMic && !snap.currentRoles.consoleId.empty()) {
    IMMDevice *defaultDev = nullptr;
    if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(eCapture, eConsole,
                                                      &defaultDev)) &&
        defaultDev) {
      IAudioSessionManager2 *mgr = nullptr;
      if (SUCCEEDED(defaultDev->Activate(__uuidof(IAudioSessionManager2),
                                         CLSCTX_ALL, nullptr,
                                         reinterpret_cast<void **>(&mgr))) &&
          mgr) {
        IAudioSessionEnumerator *sessions = nullptr;
        if (SUCCEEDED(mgr->GetSessionEnumerator(&sessions)) && sessions) {
          int count = 0;
          if (SUCCEEDED(sessions->GetCount(&count))) {
            for (int i = 0; i < count; ++i) {
              IAudioSessionControl *ctrl = nullptr;
              if (SUCCEEDED(sessions->GetSession(i, &ctrl)) && ctrl) {
                AudioSessionState state = AudioSessionStateInactive;
                if (SUCCEEDED(ctrl->GetState(&state)) &&
                    state == AudioSessionStateActive) {
                  snap.defaultInputBusy = true;
                }
                ctrl->Release();
                if (snap.defaultInputBusy)
                  break;
              }
            }
          }
          sessions->Release();
        }
        mgr->Release();
      }
      defaultDev->Release();
    }
  }

  enumerator->Release();
  return snap;
}

inline bool ApplyRestorePlan(const RestorePlan &plan) {
  if (!plan.restoreConsoleId && !plan.restoreMultimediaId &&
      !plan.restoreCommunicationsId) {
    return true;
  }
  detail::ScopedCom com;
  detail::IPolicyConfigMinimal *policy = nullptr;
  const HRESULT hr = CoCreateInstance(detail::kClsidPolicyConfigClient, nullptr,
                                      CLSCTX_ALL, detail::kIidPolicyConfig,
                                      reinterpret_cast<void **>(&policy));
  if (FAILED(hr) || !policy)
    return false;
  bool ok = true;
  if (plan.restoreConsoleId)
    ok = detail::SetDefaultEndpointRole(policy, *plan.restoreConsoleId,
                                        eConsole) &&
         ok;
  if (plan.restoreMultimediaId)
    ok = detail::SetDefaultEndpointRole(policy, *plan.restoreMultimediaId,
                                        eMultimedia) &&
         ok;
  if (plan.restoreCommunicationsId)
    ok = detail::SetDefaultEndpointRole(policy, *plan.restoreCommunicationsId,
                                        eCommunications) &&
         ok;
  policy->Release();
  return ok;
}

inline bool RecoverStaleDefaultInputBackup() {
  const auto backup = ReadDefaultInputBackup();
  if (!backup.has_value())
    return false;
  if (detail::IsRecordedProcessAlive(backup->hostPid,
                                     backup->hostCreateTime100ns)) {
    return false; // Active owner still holds temporary switch.
  }
  const auto snap = QueryWindowsDefaultInputSnapshot();
  if (!snap.nextingMicId.empty()) {
    const auto plan =
        PlanNonClobberRestore(*backup, snap.currentRoles, snap.nextingMicId);
    (void)ApplyRestorePlan(plan);
  }
  DeleteDefaultInputBackup();
  return true;
}

class DefaultInputWatcher final : public IMMNotificationClient {
public:
  DefaultInputWatcher() = default;
  ~DefaultInputWatcher() { Stop(); }

  void Start() {
    if (enumerator_)
      return;
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(comHr) && comHr != RPC_E_CHANGED_MODE)
      return;
    const bool ownsCom = (comHr == S_OK || comHr == S_FALSE);
    if (SUCCEEDED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr,
                                   CLSCTX_ALL, IID_PPV_ARGS(&enumerator_))) &&
        enumerator_) {
      comInit_ = ownsCom;
      comThreadId_ = ownsCom ? GetCurrentThreadId() : 0u;
      (void)enumerator_->RegisterEndpointNotificationCallback(this);
    } else if (ownsCom) {
      CoUninitialize();
    }
  }

  void Stop() {
    if (enumerator_) {
      (void)enumerator_->UnregisterEndpointNotificationCallback(this);
      enumerator_->Release();
      enumerator_ = nullptr;
    }
    if (comInit_ && comThreadId_ == GetCurrentThreadId()) {
      CoUninitialize();
      comInit_ = false;
      comThreadId_ = 0u;
    }
  }

  bool ConsumeChanged() { return changed_.exchange(false); }

  // IUnknown (stack/member lifetime managed by Session::Close -> Stop()).
  ULONG STDMETHODCALLTYPE AddRef() override {
    return static_cast<ULONG>(refCount_.fetch_add(1) + 1);
  }
  ULONG STDMETHODCALLTYPE Release() override {
    return static_cast<ULONG>(refCount_.fetch_sub(1) - 1);
  }
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void **ppv) override {
    if (!ppv)
      return E_POINTER;
    if (riid == __uuidof(IUnknown) || riid == __uuidof(IMMNotificationClient)) {
      *ppv = static_cast<IMMNotificationClient *>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }

  HRESULT STDMETHODCALLTYPE OnDefaultDeviceChanged(EDataFlow flow, ERole,
                                                   LPCWSTR) override {
    if (flow == eCapture)
      changed_.store(true);
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE OnDeviceAdded(LPCWSTR) override {
    changed_.store(true);
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE OnDeviceRemoved(LPCWSTR) override {
    changed_.store(true);
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE OnDeviceStateChanged(LPCWSTR, DWORD) override {
    changed_.store(true);
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE OnPropertyValueChanged(LPCWSTR,
                                                   const PROPERTYKEY) override {
    return S_OK;
  }

private:
  IMMDeviceEnumerator *enumerator_ = nullptr;
  bool comInit_ = false;
  DWORD comThreadId_ = 0u;
  std::atomic<long> refCount_{1};
  std::atomic<bool> changed_{false};
};

class TemporaryDefaultInputController {
public:
  explicit TemporaryDefaultInputController(std::string sessionId)
      : sessionId_(std::move(sessionId)) {}
  ~TemporaryDefaultInputController() { RestoreIfOwned(); }

  bool AutoSwitched() const { return ownedSwitch_; }
  const std::string &PreviousDefaultInputName() const { return previousName_; }

  // Switch all 3 Windows capture roles to Nexting Mic after atomically writing
  // `default-input-backup.json`. Returns true if switched (or already Nexting
  // Mic).
  bool TrySwitchTemporary(bool ignoreBusyCheck = false) {
    const auto snap = QueryWindowsDefaultInputSnapshot();
    if (!snap.publicDevicePresent || snap.nextingMicId.empty())
      return false;
    if (snap.defaultInputIsNextingMic)
      return true;
    if (!ignoreBusyCheck && snap.defaultInputBusy)
      return false;

    DefaultInputBackupRecord rec;
    rec.version = 1;
    rec.previousRoles = snap.currentRoles;
    rec.previousDefaultInputName = snap.defaultInputName;
    rec.switchedAtMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                           std::chrono::system_clock::now().time_since_epoch())
                           .count();
    rec.sessionId = sessionId_;
    rec.hostPid = GetCurrentProcessId();
    rec.hostCreateTime100ns = detail::CurrentProcessCreateTime100ns();
    if (!WriteDefaultInputBackup(rec))
      return false;

    detail::ScopedCom com;
    detail::IPolicyConfigMinimal *policy = nullptr;
    const HRESULT hr = CoCreateInstance(
        detail::kClsidPolicyConfigClient, nullptr, CLSCTX_ALL,
        detail::kIidPolicyConfig, reinterpret_cast<void **>(&policy));
    if (FAILED(hr) || !policy) {
      DeleteDefaultInputBackup();
      return false;
    }

    const bool consoleOk =
        detail::SetDefaultEndpointRole(policy, snap.nextingMicId, eConsole);
    const bool mediaOk =
        detail::SetDefaultEndpointRole(policy, snap.nextingMicId, eMultimedia);
    const bool commOk = detail::SetDefaultEndpointRole(
        policy, snap.nextingMicId, eCommunications);
    policy->Release();

    if (!consoleOk && !mediaOk && !commOk) {
      DeleteDefaultInputBackup();
      return false;
    }
    ownedSwitch_ = true;
    previousName_ = snap.defaultInputName;
    return true;
  }

  void DropOwnershipWithoutRestore() {
    if (!ownedSwitch_)
      return;
    ownedSwitch_ = false;
    previousName_.clear();
    DeleteDefaultInputBackup();
  }

  // If the user manually switched default input away from Nexting Mic
  // mid-session, drop temporary ownership and remove the backup immediately so
  // we never report stale temporarySwitchActive or overwrite their choice
  // later.
  bool ReconcileOwnership(const WindowsDefaultInputSnapshot &snap) {
    if (!ownedSwitch_)
      return false;
    if (!snap.defaultInputIsNextingMic) {
      DropOwnershipWithoutRestore();
      return true;
    }
    return false;
  }

  bool RestoreIfOwned() {
    if (!ownedSwitch_)
      return false;
    ownedSwitch_ = false;
    const auto backup = ReadDefaultInputBackup();
    const auto snap = QueryWindowsDefaultInputSnapshot();
    bool ok = true;
    if (backup.has_value() && !snap.nextingMicId.empty()) {
      const auto plan =
          PlanNonClobberRestore(*backup, snap.currentRoles, snap.nextingMicId);
      ok = ApplyRestorePlan(plan);
    }
    DeleteDefaultInputBackup();
    previousName_.clear();
    return ok;
  }

private:
  std::string sessionId_;
  bool ownedSwitch_ = false;
  std::string previousName_;
};

// CLI helper used by Electron Windows Settings (`--virtual-mic-status`).
inline nlohmann::json BuildVirtualMicStatusJson() {
  (void)RecoverStaleDefaultInputBackup();
  const auto telemetry = ProbeWindowsDriverTelemetry();
  const auto snap = QueryWindowsDefaultInputSnapshot();
  const bool autoSwitch = ReadAutoSwitchConfig();
  const auto backup = ReadDefaultInputBackup();
  const bool tempActive = backup.has_value() && snap.defaultInputIsNextingMic &&
                          detail::IsRecordedProcessAlive(
                              backup->hostPid, backup->hostCreateTime100ns);

  const DriverState effectiveState =
      (telemetry.state == DriverState::Ready && snap.publicDevicePresent)
          ? DriverState::Ready
      : (telemetry.state == DriverState::NotInstalled &&
         !snap.publicDevicePresent)
          ? DriverState::NotInstalled
          : DriverState::Unavailable;

  return {
      {"platformMode", "windows_acx"},
      {"requiresDriverInstall", true},
      {"driverState", ToString(effectiveState)},
      {"installed", effectiveState == DriverState::Ready},
      {"installedVersion", telemetry.version.empty()
                               ? nlohmann::json(nullptr)
                               : nlohmann::json(telemetry.version)},
      {"deviceName", kDeviceName},
      {"publicDeviceUID", snap.nextingMicId},
      {"feederDeviceUID", "\\\\.\\NextingMicFeeder"},
      {"publicDevicePresent", snap.publicDevicePresent},
      {"consumersActive", telemetry.consumersActive},
      {"defaultInputDeviceUID", snap.currentRoles.consoleId},
      {"defaultInputDeviceName", snap.defaultInputName},
      {"defaultInputIsNextingMic", snap.defaultInputIsNextingMic},
      {"defaultInputBusy", snap.defaultInputBusy},
      {"autoSwitchDefaultInput", autoSwitch},
      {"temporarySwitchActive", tempActive},
      {"previousDefaultInputName",
       tempActive && !backup->previousDefaultInputName.empty()
           ? nlohmann::json(backup->previousDefaultInputName)
           : nlohmann::json(nullptr)},
  };
}

} // namespace nexting::virtual_mic

#endif // _WIN32
