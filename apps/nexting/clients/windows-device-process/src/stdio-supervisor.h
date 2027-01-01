#pragma once
#include <atomic>
#include <cwchar>
#include <limits>
#include <aclapi.h>
#pragma comment(lib, "advapi32.lib")

// Opt-in ACP mode. The legacy harness ABI above remains NUL stdin + lifetime pipe.
// Reader/forwarder threads never own the Job or the parent process HANDLE.
namespace stdio_supervisor {
static std::string nonce;
// Lock the unique directory against replacement and protect its DACL before
// accepting startup. The OS account is the trust boundary, not other same-user
// code. No target receives this directory handle or the parent HANDLE.
static bool SecureDirectory(const wchar_t* receipt, const wchar_t* stop, const wchar_t* request) {
  const std::wstring path(receipt), stopPath(stop), requestId(request);
  const auto slash = path.find_last_of(L"\\/");
  if (slash == std::wstring::npos || path.substr(slash + 1) != L"receipt.json" ||
      stopPath != path.substr(0, slash + 1) + L"stop" || requestId.size() != 64 ||
      requestId.find_first_not_of(L"0123456789abcdef") != std::wstring::npos) return false;
  wchar_t volume[MAX_PATH]{};
  if (!GetVolumePathNameW(path.substr(0, slash).c_str(), volume, MAX_PATH) || GetDriveTypeW(volume) != DRIVE_FIXED) return false;
  for (const auto c : requestId) nonce.push_back(static_cast<char>(c));
  HANDLE directory = CreateFileW(path.substr(0, slash).c_str(), READ_CONTROL | WRITE_DAC | FILE_LIST_DIRECTORY,
    FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (directory == INVALID_HANDLE_VALUE) return false;
  BY_HANDLE_FILE_INFORMATION info{};
  if (!GetFileInformationByHandle(directory, &info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) return false;
  // Keep directory open until process exit (no FILE_SHARE_DELETE).
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
  DWORD size = 0;
  GetTokenInformation(token, TokenUser, nullptr, 0, &size);
  std::vector<char> user(size);
  if (!GetTokenInformation(token, TokenUser, user.data(), size, &size)) return false;
  CloseHandle(token);
  EXPLICIT_ACCESSW access{};
  access.grfAccessPermissions = FILE_ALL_ACCESS;
  access.grfAccessMode = SET_ACCESS;
  access.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
  access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
  access.Trustee.TrusteeType = TRUSTEE_IS_USER;
  access.Trustee.ptstrName = static_cast<LPWSTR>(reinterpret_cast<TOKEN_USER*>(user.data())->User.Sid);
  PACL acl = nullptr;
  if (SetEntriesInAclW(1, &access, nullptr, &acl) != ERROR_SUCCESS) return false;
  const auto result = SetSecurityInfo(directory, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
    nullptr, nullptr, acl, nullptr);
  LocalFree(acl);
  return result == ERROR_SUCCESS && GetFileAttributesW(receipt) == INVALID_FILE_ATTRIBUTES;
}
struct Input {
  HANDLE pipe = nullptr;
  HANDLE target = nullptr;
  std::atomic<bool> stopping{false};
  std::vector<std::wstring> fields;
  bool valid = false;
};
static DWORD WINAPI Startup(void* raw) {
  auto& input = *static_cast<Input*>(raw);
  uint32_t count = 0;
  if (!Read(input.pipe, &count, 4) || count < 2 || count > 130) return 1;
  size_t total = 0;
  for (uint32_t i = 0; i < count; ++i) {
    uint32_t chars = 0;
    if (input.stopping || !Read(input.pipe, &chars, 4) || chars > 32768 || (total += chars) > 524288) return 1;
    std::wstring value(chars, L'\0');
    if (!Read(input.pipe, value.data(), chars * 2) || value.find(L'\0') != std::wstring::npos) return 1;
    input.fields.push_back(std::move(value));
  }
  input.valid = !input.fields[0].empty() && !input.fields[1].empty();
  return input.valid ? 0 : 1;
}
static DWORD WINAPI Forward(void* raw) {
  auto& input = *static_cast<Input*>(raw);
  char buffer[16384];
  while (!input.stopping) {
    DWORD count = 0;
    if (!ReadFile(input.pipe, buffer, sizeof(buffer), &count, nullptr) || !count) break;
    DWORD offset = 0;
    while (offset < count && !input.stopping) {
      DWORD written = 0;
      if (!WriteFile(input.target, buffer + offset, count - offset, &written, nullptr) || !written) return 1;
      offset += written;
    }
  }
  return 0;
}
// Cancellation can race a thread entering ReadFile/WriteFile. Reissue within a
// bounded join; never close its buffer/handles while synchronous I/O is pending.
static bool Join(HANDLE thread, Input& input) {
  input.stopping = true;
  const auto deadline = GetTickCount64() + 500;
  while (WaitForSingleObject(thread, 0) == WAIT_TIMEOUT && GetTickCount64() < deadline) {
    CancelSynchronousIo(thread);
    WaitForSingleObject(thread, 10);
  }
  return WaitForSingleObject(thread, 0) == WAIT_OBJECT_0;
}
static bool StopRequested(const wchar_t* file) {
  if (GetFileAttributesW(file) != INVALID_FILE_ATTRIBUTES) return true;
  const auto error = GetLastError();
  // Losing access to our control directory is a stop, never permission to continue.
  return error != ERROR_FILE_NOT_FOUND && error != ERROR_PATH_NOT_FOUND;
}
static HANDLE Parent(const wchar_t* pidText) {
  wchar_t* end = nullptr;
  const auto pid = wcstoull(pidText, &end, 10);
  if (!*pidText || *end || !pid || pid > (std::numeric_limits<DWORD>::max)()) return nullptr;
  HANDLE parent = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, static_cast<DWORD>(pid));
  if (!parent) return nullptr;
  FILETIME birth{}, selfBirth{}, ignored1{}, ignored2{}, ignored3{};
  // The trusted launcher supplies its own PID. A PID reused after this helper
  // started is rejected; after this check the retained HANDLE pins the object.
  if (!GetProcessTimes(parent, &birth, &ignored1, &ignored2, &ignored3) ||
      !GetProcessTimes(GetCurrentProcess(), &selfBirth, &ignored1, &ignored2, &ignored3) ||
      CompareFileTime(&birth, &selfBirth) >= 0 || WaitForSingleObject(parent, 0) != WAIT_TIMEOUT) {
    CloseHandle(parent); return nullptr;
  }
  return parent;
}
[[noreturn]] static void Finish(const wchar_t* receipt, bool spawnError, DWORD code, bool confirmed) {
  if (confirmed) {
    const auto data = std::string("{\"version\":1,\"nonce\":\"") + nonce + "\",\"activeProcesses\":0,\"spawnError\":" +
      (spawnError ? "true" : "false") + ",\"exitCode\":" + std::to_string(code) + "}";
    HANDLE file = CreateFileW(receipt, GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file != INVALID_HANDLE_VALUE) {
      DWORD written = 0;
      const BOOL ok = WriteFile(file, data.data(), static_cast<DWORD>(data.size()), &written, nullptr);
      const BOOL flushed = FlushFileBuffers(file);
      CloseHandle(file);
      if (ok && flushed && written == data.size()) ExitProcess(0);
    }
  }
  // Process exit ends any uncancellable I/O thread and closes the non-inherited
  // kill-on-close Job. No positive receipt is emitted for an unconfirmed cleanup.
  ExitProcess(125);
}
static bool EmptyJob(HANDLE job, DWORD code) {
  if (!TerminateJobObject(job, code)) return false;
  const auto deadline = GetTickCount64() + 2500;
  do {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info{};
    if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &info, sizeof(info), nullptr)) return false;
    if (!info.ActiveProcesses) return true;
    Sleep(10);
  } while (GetTickCount64() < deadline);
  return false;
}
} // namespace stdio_supervisor

static int RunStdioSupervisor(const wchar_t* receipt, const wchar_t* parentPid, const wchar_t* stopFile, const wchar_t* request) {
  using namespace stdio_supervisor;
  if (!SecureDirectory(receipt, stopFile, request)) ExitProcess(125);
  HANDLE parent = Parent(parentPid);
  if (!parent) Finish(receipt, true, ERROR_INVALID_HANDLE, true);
  // Heap lifetime deliberately extends through ExitProcess even if I/O cannot be
  // cancelled. No returning stack buffer can be used by a surviving thread.
  auto* input = new Input;
  input->pipe = GetStdHandle(STD_INPUT_HANDLE);
  HANDLE reader = CreateThread(nullptr, 0, Startup, input, 0, nullptr);
  if (!reader) Finish(receipt, true, GetLastError(), true);
  HANDLE startupWait[] = {parent, reader};
  const auto startupDeadline = GetTickCount64() + 5000;
  DWORD ready;
  do {
    ready = WaitForMultipleObjects(2, startupWait, FALSE, 25);
  } while (ready == WAIT_TIMEOUT && GetTickCount64() < startupDeadline && !StopRequested(stopFile));
  if (ready != WAIT_OBJECT_0 + 1 || !input->valid || StopRequested(stopFile)) {
    const bool joined = Join(reader, *input);
    Finish(receipt, true, ERROR_OPERATION_ABORTED, joined);
  }
  CloseHandle(reader);
  std::wstring command = Quote(input->fields[0]);
  for (size_t i = 2; i < input->fields.size(); ++i) command += L" " + Quote(input->fields[i]);
  if (command.size() > 32766) Finish(receipt, true, ERROR_BAD_LENGTH, true);
  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (!job) Finish(receipt, true, GetLastError(), true);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limit{};
  limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limit, sizeof(limit))) Finish(receipt, true, GetLastError(), true);
  SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
  HANDLE targetIn = nullptr, out = nullptr, err = nullptr;
  const HANDLE self = GetCurrentProcess();
  if (!CreatePipe(&targetIn, &input->target, &sa, 16384) ||
      !SetHandleInformation(input->target, HANDLE_FLAG_INHERIT, 0) ||
      !DuplicateHandle(self, GetStdHandle(STD_OUTPUT_HANDLE), self, &out, 0, TRUE, DUPLICATE_SAME_ACCESS) ||
      !DuplicateHandle(self, GetStdHandle(STD_ERROR_HANDLE), self, &err, 0, TRUE, DUPLICATE_SAME_ACCESS)) Finish(receipt, true, GetLastError(), true);
  SIZE_T size = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
  std::vector<char> memory(size);
  auto attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(memory.data());
  HANDLE inherited[] = {targetIn, out, err};
  if (!InitializeProcThreadAttributeList(attributes, 1, 0, &size) ||
      !UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited, sizeof(inherited), nullptr, nullptr)) Finish(receipt, true, GetLastError(), true);
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = targetIn;
  startup.StartupInfo.hStdOutput = out;
  startup.StartupInfo.hStdError = err;
  startup.lpAttributeList = attributes;
  PROCESS_INFORMATION process{};
  const BOOL created = CreateProcessW(input->fields[0].c_str(), command.data(), nullptr, nullptr, TRUE,
    CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, nullptr, input->fields[1].c_str(), &startup.StartupInfo, &process);
  const DWORD createError = GetLastError();
  DeleteProcThreadAttributeList(attributes);
  CloseHandle(targetIn); CloseHandle(out); CloseHandle(err);
  if (!created) Finish(receipt, true, createError, true);
  if (!AssignProcessToJobObject(job, process.hProcess)) {
    const DWORD error = GetLastError();
    const BOOL terminated = TerminateProcess(process.hProcess, 125);
    Finish(receipt, true, error, terminated && WaitForSingleObject(process.hProcess, 2500) == WAIT_OBJECT_0);
  }
  // Parent exit/stop during startup cannot authorize a late target launch.
  if (WaitForSingleObject(parent, 0) != WAIT_TIMEOUT || StopRequested(stopFile)) Finish(receipt, true, ERROR_OPERATION_ABORTED, EmptyJob(job, 125));
  HANDLE forwarder = CreateThread(nullptr, 0, Forward, input, 0, nullptr);
  if (!forwarder) Finish(receipt, true, GetLastError(), EmptyJob(job, 125));
  if (ResumeThread(process.hThread) == static_cast<DWORD>(-1)) {
    const DWORD error = GetLastError();
    const bool joined = Join(forwarder, *input);
    const bool empty = EmptyJob(job, 125);
    Finish(receipt, true, error, joined && empty);
  }
  CloseHandle(process.hThread);
  HANDLE waiting[] = {parent, process.hProcess, forwarder};
  DWORD wait;
  do { wait = WaitForMultipleObjects(3, waiting, FALSE, 25); }
  while (wait == WAIT_TIMEOUT && !StopRequested(stopFile));
  // Forwarder EOF or explicit stop: cancel blocked input, close child's stdin,
  // allow bounded graceful exit, then retire *all* Job members. Parent death
  // and leader exit never wait on stdout, stderr or a blocked forwarding write.
  const bool joined = Join(forwarder, *input);
  if (joined) { CloseHandle(input->target); input->target = nullptr; }
  if (wait == WAIT_OBJECT_0 + 2 || wait == WAIT_TIMEOUT) WaitForSingleObject(process.hProcess, 500);
  DWORD code = 1;
  const BOOL known = GetExitCodeProcess(process.hProcess, &code);
  if (code == STILL_ACTIVE) code = 1;
  const bool empty = EmptyJob(job, code);
  Finish(receipt, false, code, joined && known && empty && wait != WAIT_FAILED);
}
