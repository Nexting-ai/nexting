#pragma once
// The terminal host sits next to this folder or below packages/.
#if __has_include("../../terminal-host/native/windows/security.hpp")
#include "../../terminal-host/native/windows/security.hpp"
#else
#include "../../../../../packages/terminal-host/native/windows/security.hpp"
#endif
#include "terminal_protocol.hpp"
#include <wtsapi32.h>
#include <lm.h>
#include <atomic>
#include <mutex>
#pragma comment(lib,"wtsapi32.lib")
#pragma comment(lib,"netapi32.lib")
namespace nexting::terminal {
inline std::string Utf8(const std::wstring& value){if(value.empty())return{};int n=WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,value.data(),static_cast<int>(value.size()),nullptr,0,nullptr,nullptr);Check(n>0);std::string out(static_cast<size_t>(n),0);Check(WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,value.data(),static_cast<int>(value.size()),out.data(),n,nullptr,nullptr)>0);return out;}
struct Secret {
 std::string bytes;
 Secret()=default;Secret(const Secret&)=delete;Secret& operator=(const Secret&)=delete;
 Secret(Secret&& other)noexcept:bytes(std::move(other.bytes)){};
 Secret& operator=(Secret&& other)noexcept{if(this!=&other){if(!bytes.empty())SecureZeroMemory(bytes.data(),bytes.size());bytes=std::move(other.bytes);}return *this;}
 ~Secret(){if(!bytes.empty())SecureZeroMemory(bytes.data(),bytes.size());}
};
struct Observation {std::string owner,session,lock="unknown";bool available=false;uint64_t epoch=0,revision=0;};
class OsMonitor {
 std::atomic<uint64_t> invalidations_{0};std::atomic<bool> stopping_{false},notificationsReady_{false};std::thread notifications_;std::atomic<DWORD> notificationThread_{0};
 Observation last_;uint64_t consumed_=0;
 static LRESULT CALLBACK WindowProc(HWND hwnd,UINT message,WPARAM w,LPARAM l){auto* self=reinterpret_cast<OsMonitor*>(GetWindowLongPtrW(hwnd,GWLP_USERDATA));if(message==WM_NCCREATE){self=static_cast<OsMonitor*>(reinterpret_cast<CREATESTRUCTW*>(l)->lpCreateParams);SetWindowLongPtrW(hwnd,GWLP_USERDATA,reinterpret_cast<LONG_PTR>(self));}
  if(self&&(message==WM_WTSSESSION_CHANGE||message==WM_POWERBROADCAST))self->invalidations_.fetch_add(1);
  if(message==WM_CLOSE){DestroyWindow(hwnd);return 0;}if(message==WM_DESTROY){PostQuitMessage(0);return 0;}return DefWindowProcW(hwnd,message,w,l);
 }
 public:
 OsMonitor(){notifications_=std::thread([this]{MSG initialize;PeekMessageW(&initialize,nullptr,WM_USER,WM_USER,PM_NOREMOVE);notificationThread_=GetCurrentThreadId();if(stopping_)return;WNDCLASSW wc{};wc.lpfnWndProc=WindowProc;wc.hInstance=GetModuleHandleW(nullptr);wc.lpszClassName=L"NextingTerminalSessionMonitor";RegisterClassW(&wc);HWND window=CreateWindowExW(0,wc.lpszClassName,L"",0,0,0,0,0,nullptr,nullptr,wc.hInstance,this);if(!window||!WTSRegisterSessionNotification(window,NOTIFY_FOR_THIS_SESSION)){invalidations_++;if(window)DestroyWindow(window);return;}
  notificationsReady_=true;MSG message;while(!stopping_&&GetMessageW(&message,nullptr,0,0)>0){TranslateMessage(&message);DispatchMessageW(&message);}notificationsReady_=false;WTSUnRegisterSessionNotification(window);if(IsWindow(window))DestroyWindow(window);
 });}
 ~OsMonitor(){stopping_=true;if(notificationThread_)PostThreadMessageW(notificationThread_.load(),WM_QUIT,0,0);if(notifications_.joinable())notifications_.join();}
 Observation refresh(){
  Observation value;value.revision=last_.revision+1;value.epoch=last_.epoch;DWORD session=0;
  try{value.owner=Utf8(terminal_win::CurrentSid());Check(ProcessIdToSessionId(GetCurrentProcessId(),&session)!=0);value.session=std::to_string(session);
   LPWSTR buffer=nullptr;DWORD size=0;
   if(WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE,session,WTSSessionInfoEx,&buffer,&size)){
    if(size>=sizeof(WTSINFOEXW)){const auto* info=reinterpret_cast<const WTSINFOEXW*>(buffer);if(info->Level==1){const auto& detail=info->Data.WTSInfoExLevel1;value.session+="-"+std::to_string(detail.LogonTime.QuadPart);value.available=detail.SessionId==session&&detail.SessionState==WTSActive&&detail.LogonTime.QuadPart>0;if(value.available){if(detail.SessionFlags==WTS_SESSIONSTATE_LOCK)value.lock="locked";else if(detail.SessionFlags==WTS_SESSIONSTATE_UNLOCK)value.lock="unlocked";}}}WTSFreeMemory(buffer);
   }
  }catch(...){value.available=false;value.lock="unknown";}
  if(!notificationsReady_){value.available=false;value.lock="unknown";}
  const auto invalidation=invalidations_.load();const bool transition=invalidation!=consumed_||value.owner!=last_.owner||value.session!=last_.session||value.available!=last_.available||value.lock!=last_.lock;
  if(transition)++value.epoch;consumed_=invalidation;last_=value;return value;
 }
};
inline std::string VerifyPassword(std::string_view password,const Observation& expected){
 if(!expected.available||expected.lock=="unknown")return "unsupported";
 try{
  Codepoints(password);if(password.empty()||password.size()>4096||password.find('\0')!=std::string_view::npos)return "invalid";
  terminal_win::Handle own;terminal_win::Require(OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,own.put())!=0);auto self=terminal_win::TokenSid(own);auto* sid=reinterpret_cast<TOKEN_USER*>(self.data())->User.Sid;
  wchar_t name[256],domain[256],computer[256];DWORD nameSize=256,domainSize=256,computerSize=256;SID_NAME_USE use{};
  if(!LookupAccountSidW(nullptr,sid,name,&nameSize,domain,&domainSize,&use)||use!=SidTypeUser||!GetComputerNameW(computer,&computerSize)||_wcsicmp(domain,computer)!=0)return "unsupported";
  LPBYTE info=nullptr;if(NetUserGetInfo(nullptr,name,4,&info)!=NERR_Success)return "unsupported";const auto* user=reinterpret_cast<USER_INFO_4*>(info);const bool local=EqualSid(user->usri4_user_sid,sid)&&!(user->usri4_flags&UF_ACCOUNTDISABLE);NetApiBufferFree(info);if(!local)return "unsupported";
  int n=MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,password.data(),static_cast<int>(password.size()),nullptr,0);if(n<=0)return "invalid";std::vector<wchar_t> secret(static_cast<size_t>(n)+1);if(MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,password.data(),static_cast<int>(password.size()),secret.data(),n)!=n){SecureZeroMemory(secret.data(),secret.size()*sizeof(wchar_t));return "invalid";}
  terminal_win::Handle verified;const bool ok=LogonUserW(name,L".",secret.data(),LOGON32_LOGON_NETWORK,LOGON32_PROVIDER_DEFAULT,verified.put())!=0;SecureZeroMemory(secret.data(),secret.size()*sizeof(wchar_t));if(!ok)return "invalid";
  auto token=terminal_win::TokenSid(verified);return EqualSid(reinterpret_cast<TOKEN_USER*>(token.data())->User.Sid,sid)?"success":"invalid";
 }catch(...){return "unsupported";}
}
struct PasswordPrompt {std::vector<wchar_t> password=std::vector<wchar_t>(4097);std::atomic<bool>* cancel=nullptr;bool accepted=false;~PasswordPrompt(){SecureZeroMemory(password.data(),password.size()*sizeof(wchar_t));}};
inline LRESULT CALLBACK PasswordWindow(HWND hwnd,UINT message,WPARAM w,LPARAM l){
 auto* prompt=reinterpret_cast<PasswordPrompt*>(GetWindowLongPtrW(hwnd,GWLP_USERDATA));
 if(message==WM_NCCREATE){prompt=static_cast<PasswordPrompt*>(reinterpret_cast<CREATESTRUCTW*>(l)->lpCreateParams);SetWindowLongPtrW(hwnd,GWLP_USERDATA,reinterpret_cast<LONG_PTR>(prompt));}
 if(message==WM_CREATE){CreateWindowW(L"STATIC",L"Enter the target computer's account password (not PIN).\nThis does not unlock its screen.",WS_CHILD|WS_VISIBLE,20,20,390,44,hwnd,nullptr,nullptr,nullptr);
  HWND edit=CreateWindowExW(WS_EX_CLIENTEDGE,L"EDIT",L"",WS_CHILD|WS_VISIBLE|WS_TABSTOP|ES_PASSWORD|ES_AUTOHSCROLL,20,75,390,28,hwnd,reinterpret_cast<HMENU>(100),nullptr,nullptr);SendMessageW(edit,EM_SETLIMITTEXT,4096,0);
  CreateWindowW(L"BUTTON",L"Verify",WS_CHILD|WS_VISIBLE|WS_TABSTOP|BS_DEFPUSHBUTTON,220,120,90,30,hwnd,reinterpret_cast<HMENU>(IDOK),nullptr,nullptr);CreateWindowW(L"BUTTON",L"Cancel",WS_CHILD|WS_VISIBLE|WS_TABSTOP,320,120,90,30,hwnd,reinterpret_cast<HMENU>(IDCANCEL),nullptr,nullptr);SetFocus(edit);SetTimer(hwnd,1,100,nullptr);return 0;
 }
 if(message==WM_TIMER&&prompt&&prompt->cancel->load()){DestroyWindow(hwnd);return 0;}
 if(message==WM_COMMAND&&(LOWORD(w)==IDOK||LOWORD(w)==IDCANCEL)){if(LOWORD(w)==IDOK&&prompt){const int length=GetWindowTextW(GetDlgItem(hwnd,100),prompt->password.data(),4097);prompt->accepted=length>0;}SetWindowTextW(GetDlgItem(hwnd,100),L"");DestroyWindow(hwnd);return 0;}
 if(message==WM_CLOSE){SetWindowTextW(GetDlgItem(hwnd,100),L"");DestroyWindow(hwnd);return 0;}if(message==WM_DESTROY){PostQuitMessage(0);return 0;}return DefWindowProcW(hwnd,message,w,l);
}
inline Secret PromptPassword(std::atomic<bool>& cancelled){
 PasswordPrompt prompt;prompt.cancel=&cancelled;WNDCLASSW wc{};wc.lpfnWndProc=PasswordWindow;wc.hInstance=GetModuleHandleW(nullptr);wc.lpszClassName=L"NextingTerminalPassword";wc.hCursor=LoadCursor(nullptr,IDC_ARROW);wc.hbrBackground=reinterpret_cast<HBRUSH>(COLOR_WINDOW+1);RegisterClassW(&wc);
 HWND window=CreateWindowExW(WS_EX_DLGMODALFRAME,wc.lpszClassName,L"Nexting — Verify target account",WS_OVERLAPPED|WS_CAPTION|WS_SYSMENU, CW_USEDEFAULT,CW_USEDEFAULT,450,205,nullptr,nullptr,wc.hInstance,&prompt);Secret result;if(!window)return result;
 ShowWindow(window,SW_SHOW);SetForegroundWindow(window);MSG message;while(GetMessageW(&message,nullptr,0,0)>0){if(!IsDialogMessageW(window,&message)){TranslateMessage(&message);DispatchMessageW(&message);}}
 if(prompt.accepted&&!cancelled){const int count=static_cast<int>(wcslen(prompt.password.data()));const int length=WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,prompt.password.data(),count,nullptr,0,nullptr,nullptr);if(length>0&&length<=4096){result.bytes.resize(static_cast<size_t>(length));WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,prompt.password.data(),count,result.bytes.data(),length,nullptr,nullptr);}if(result.bytes.size()>4096){SecureZeroMemory(result.bytes.data(),result.bytes.size());result.bytes.clear();}}return result;
}
}
