#pragma once
#include "security.hpp"
#include <userenv.h>
#include <array>
#include <chrono>
#include <thread>
#include <atomic>
#pragma comment(lib,"userenv.lib")
#pragma comment(lib,"version.lib")
namespace terminal_win {
class ConPty {
 Handle job_, process_, thread_, input_, output_;
 HPCON console_=nullptr;
 std::atomic<bool> active_{false};
 DWORD pid_=0;
 std::wstring shell_,description_;
 public:
 ConPty(short cols,short rows){
  RequireUnelevated();Require(cols>=2&&cols<=1000&&rows>=1&&rows<=1000);
  // Select the OS-shipped PowerShell explicitly; no PATH search or shell fallback.
  wchar_t system[MAX_PATH];UINT n=GetSystemDirectoryW(system,MAX_PATH);Require(n>0&&n<MAX_PATH);
  shell_=std::wstring(system)+L"\\WindowsPowerShell\\v1.0\\powershell.exe";
  Require(GetFileAttributesW(shell_.c_str())!=INVALID_FILE_ATTRIBUTES);
  DWORD ignored=0;const DWORD versionSize=GetFileVersionInfoSizeW(shell_.c_str(),&ignored);Require(versionSize>0&&versionSize<1048576);std::vector<unsigned char> version(versionSize);Require(GetFileVersionInfoW(shell_.c_str(),0,versionSize,version.data())!=0);
  VS_FIXEDFILEINFO* fileInfo=nullptr;UINT infoSize=0;Require(VerQueryValueW(version.data(),L"\\",reinterpret_cast<void**>(&fileInfo),&infoSize)!=0&&infoSize>=sizeof(VS_FIXEDFILEINFO)&&fileInfo->dwSignature==0xfeef04bd);
  description_=L"Windows PowerShell (powershell.exe "+std::to_wstring(HIWORD(fileInfo->dwFileVersionMS))+L"."+std::to_wstring(LOWORD(fileInfo->dwFileVersionMS))+L"."+std::to_wstring(HIWORD(fileInfo->dwFileVersionLS))+L"."+std::to_wstring(LOWORD(fileInfo->dwFileVersionLS))+L")";
  Handle inRead,outWrite;Require(CreatePipe(inRead.put(),input_.put(),nullptr,65536)!=0);Require(CreatePipe(output_.put(),outWrite.put(),nullptr,65536)!=0);
  Require(SUCCEEDED(CreatePseudoConsole({cols,rows},inRead,outWrite,0,&console_)));
  try {
   job_=Handle(CreateJobObjectW(nullptr,nullptr));Require(job_.value!=nullptr);
   JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};limits.BasicLimitInformation.LimitFlags=JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
   Require(SetInformationJobObject(job_,JobObjectExtendedLimitInformation,&limits,sizeof(limits))!=0);
   SIZE_T bytes=0;InitializeProcThreadAttributeList(nullptr,1,0,&bytes);Require(bytes>0);
   std::vector<unsigned char> storage(bytes);auto* attributes=reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
   Require(InitializeProcThreadAttributeList(attributes,1,0,&bytes)!=0);
   const bool configured=UpdateProcThreadAttribute(attributes,0,PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,console_,sizeof(console_),nullptr,nullptr)!=0;
   if(!configured){DeleteProcThreadAttributeList(attributes);Require(false);}
   STARTUPINFOEXW startup{};startup.StartupInfo.cb=sizeof(startup);startup.StartupInfo.dwFlags=STARTF_USESHOWWINDOW;startup.StartupInfo.wShowWindow=SW_HIDE;startup.lpAttributeList=attributes;
   Handle token;Require(OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,token.put())!=0);
   DWORD count=0;GetUserProfileDirectoryW(token,nullptr,&count);std::vector<wchar_t> home(count);Require(count>0&&GetUserProfileDirectoryW(token,home.data(),&count)!=0);
   std::wstring command=L"\""+shell_+L"\" -NoLogo";PROCESS_INFORMATION info{};
   // PowerShell needs the ConPTY handles. The helper's standard handles carry bootstrap I/O.
   const std::array<DWORD,3> standardHandles{STD_INPUT_HANDLE,STD_OUTPUT_HANDLE,STD_ERROR_HANDLE};
   std::array<HANDLE,3> savedHandles{};
   bool cleared=true;
   for(size_t i=0;i<standardHandles.size();++i){
    savedHandles[i]=GetStdHandle(standardHandles[i]);
    if(!SetStdHandle(standardHandles[i],nullptr))cleared=false;
   }
   const bool created=cleared&&CreateProcessW(shell_.c_str(),command.data(),nullptr,nullptr,FALSE,EXTENDED_STARTUPINFO_PRESENT|CREATE_SUSPENDED|CREATE_UNICODE_ENVIRONMENT,nullptr,home.data(),&startup.StartupInfo,&info)!=0;
   bool restored=true;
   for(size_t i=0;i<standardHandles.size();++i){
    if(!SetStdHandle(standardHandles[i],savedHandles[i]))restored=false;
   }
   DeleteProcThreadAttributeList(attributes);Require(created);process_=Handle(info.hProcess);thread_=Handle(info.hThread);pid_=info.dwProcessId;
   // The root has not executed a single instruction. It cannot escape before enrollment.
   if(!AssignProcessToJobObject(job_,process_)||!restored){TerminateProcess(process_,1);WaitForSingleObject(process_,2000);Require(false);}
  }catch(...){if(console_){ClosePseudoConsole(console_);console_=nullptr;}throw;}
 }
 ~ConPty(){if(job_.value)TerminateJobObject(job_,1);if(console_)ClosePseudoConsole(console_);}
 DWORD pid()const{return pid_;} const std::wstring& shell()const{return description_;}
 HANDLE output()const{return output_;}
 void closeConsole(){if(console_){auto value=console_;console_=nullptr;ClosePseudoConsole(value);}}
 void activate(){Require(!active_);Require(ResumeThread(thread_)==1);active_=true;thread_.reset();}
 void write(const void* data,DWORD size){Require(active_&&size<=65536);WriteExact(input_,data,size);}
 void resize(short cols,short rows){Require(cols>=2&&cols<=1000&&rows>=1&&rows<=1000);Require(SUCCEEDED(ResizePseudoConsole(console_,{cols,rows})));}
 bool exited(DWORD& code){if(WaitForSingleObject(process_,0)!=WAIT_OBJECT_0)return false;return GetExitCodeProcess(process_,&code)!=0;}
 bool stop(DWORD budget){
  if(!TerminateJobObject(job_,1))return false;
  const auto end=GetTickCount64()+(std::min)(budget,DWORD(5000));
  do{JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info{};if(!QueryInformationJobObject(job_,JobObjectBasicAccountingInformation,&info,sizeof(info),nullptr))return false;if(info.ActiveProcesses==0)return true;Sleep(10);}while(GetTickCount64()<end);
  return false;
 }
};
}
