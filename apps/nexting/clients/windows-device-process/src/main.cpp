#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <cstdint>
#include <string>
#include <vector>

// This process owns one non-inherited Job Object. No process can execute before assignment.
// The inherited stdin is a lifetime pipe from the harness; descendants receive NUL instead.
static bool Read(HANDLE pipe, void* value, DWORD size) {
  auto p = static_cast<char*>(value);
  while (size) { DWORD n = 0; if (!ReadFile(pipe, p, size, &n, nullptr) || !n) return false; p += n; size -= n; }
  return true;
}
static std::wstring Quote(const std::wstring& value) {
  std::wstring out = L"\""; size_t slashes = 0;
  for (const auto c : value) {
    if (c == L'\\') { ++slashes; continue; }
    out.append(slashes * (c == L'"' ? 2 : 1), L'\\'); slashes = 0;
    if (c == L'"') out += L'\\'; out += c;
  }
  out.append(slashes * 2, L'\\'); out += L'"'; return out;
}
static DWORD WINAPI WatchParent(void* event) {
  char byte; DWORD n;
  while (ReadFile(GetStdHandle(STD_INPUT_HANDLE), &byte, 1, &n, nullptr) && n) {}
  SetEvent(static_cast<HANDLE>(event)); return 0;
}
static void Receipt(const wchar_t* file, bool spawned, DWORD code) {
  const auto data = std::string("{\"spawnError\":") + (spawned ? "false" : "true") + ",\"exitCode\":" + std::to_string(code) + "}";
  HANDLE h = CreateFileW(file, GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return;
  DWORD n; WriteFile(h, data.data(), static_cast<DWORD>(data.size()), &n, nullptr); FlushFileBuffers(h); CloseHandle(h);
}
#include "stdio-supervisor.h"

int wmain(int argc, wchar_t** argv) {
  if (argc == 6 && std::wstring(argv[1]) == L"--stdio-v1") return RunStdioSupervisor(argv[2], argv[3], argv[4], argv[5]);
  if (argc != 2) return 125;
  const auto fail = [&](DWORD code) { Receipt(argv[1], false, code); return 125; };
  uint32_t count = 0; const HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
  if (!Read(input, &count, 4) || count < 2 || count > 130) return fail(ERROR_INVALID_DATA);
  std::vector<std::wstring> fields; size_t total = 0;
  for (uint32_t i = 0; i < count; ++i) {
    uint32_t chars = 0;
    if (!Read(input, &chars, 4) || chars > 32768 || (total += chars) > 524288) return fail(ERROR_INVALID_DATA);
    std::wstring value(chars, L'\0');
    if (!Read(input, value.data(), chars * 2) || value.find(L'\0') != std::wstring::npos) return fail(ERROR_INVALID_DATA);
    fields.push_back(std::move(value));
  }
  std::wstring command = Quote(fields[0]);
  for (size_t i = 2; i < fields.size(); ++i) command += L" " + Quote(fields[i]);
  if (command.size() > 32766) return fail(ERROR_BAD_LENGTH);
  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (!job) return fail(GetLastError());
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limit{}; limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limit, sizeof(limit))) { CloseHandle(job); return fail(GetLastError()); }
  SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
  HANDLE nullIn = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, nullptr);
  HANDLE out = nullptr, err = nullptr;
  const HANDLE self = GetCurrentProcess();
  if (nullIn == INVALID_HANDLE_VALUE || !DuplicateHandle(self, GetStdHandle(STD_OUTPUT_HANDLE), self, &out, 0, TRUE, DUPLICATE_SAME_ACCESS)
      || !DuplicateHandle(self, GetStdHandle(STD_ERROR_HANDLE), self, &err, 0, TRUE, DUPLICATE_SAME_ACCESS)) { CloseHandle(job); return fail(GetLastError()); }
  SIZE_T size = 0; InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
  std::vector<char> memory(size); auto attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(memory.data());
  HANDLE inherited[] = {nullIn, out, err};
  if (!InitializeProcThreadAttributeList(attributes, 1, 0, &size) || !UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited, sizeof(inherited), nullptr, nullptr)) { CloseHandle(job); return fail(GetLastError()); }
  STARTUPINFOEXW startup{}; startup.StartupInfo.cb = sizeof(startup); startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = nullIn; startup.StartupInfo.hStdOutput = out; startup.StartupInfo.hStdError = err; startup.lpAttributeList = attributes;
  PROCESS_INFORMATION process{};
  const BOOL created = CreateProcessW(fields[0].c_str(), command.data(), nullptr, nullptr, TRUE,
    CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, nullptr, fields[1].c_str(), &startup.StartupInfo, &process);
  const DWORD createError = GetLastError(); DeleteProcThreadAttributeList(attributes); CloseHandle(nullIn); CloseHandle(out); CloseHandle(err);
  if (!created) { CloseHandle(job); return fail(createError); }
  if (!AssignProcessToJobObject(job, process.hProcess)) {
    const DWORD code = GetLastError(); TerminateProcess(process.hProcess, 125); WaitForSingleObject(process.hProcess, INFINITE);
    CloseHandle(process.hThread); CloseHandle(process.hProcess); CloseHandle(job); return fail(code);
  }
  HANDLE cancelled = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  HANDLE watcher = cancelled ? CreateThread(nullptr, 0, WatchParent, cancelled, 0, nullptr) : nullptr;
  if (!watcher) { const DWORD error = GetLastError(); TerminateJobObject(job, 125); WaitForSingleObject(process.hProcess, INFINITE); CloseHandle(job); return fail(error); }
  if (ResumeThread(process.hThread) == static_cast<DWORD>(-1)) {
    const DWORD error = GetLastError(); TerminateJobObject(job, 125); WaitForSingleObject(process.hProcess, INFINITE); CloseHandle(job); return fail(error);
  }
  CloseHandle(process.hThread);
  HANDLE waiting[] = {process.hProcess, cancelled};
  const DWORD wait = WaitForMultipleObjects(2, waiting, FALSE, INFINITE);
  DWORD code = 1; const BOOL exitKnown = GetExitCodeProcess(process.hProcess, &code);
  // Completion of the leader does not authorize its descendants to outlive this operation.
  const BOOL terminated = TerminateJobObject(job, code == STILL_ACTIVE ? 1 : code);
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
  BOOL confirmed = FALSE;
  const auto deadline = GetTickCount64() + 2500;
  while ((confirmed = QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), nullptr)) && accounting.ActiveProcesses && GetTickCount64() < deadline) Sleep(10);
  CloseHandle(process.hProcess); CloseHandle(job);
  if (!confirmed || accounting.ActiveProcesses || !terminated || !exitKnown || wait == WAIT_FAILED) return 125;
  Receipt(argv[1], true, code == STILL_ACTIVE ? 1 : code);
  // The watcher owns only this process's lifetime pipe and is ended by process exit.
  CloseHandle(watcher); return 0;
}
