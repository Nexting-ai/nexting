#pragma once
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <sddl.h>
#include <string>
#include <vector>
#include <stdexcept>
#include <utility>
#include <algorithm>
#pragma comment(lib, "advapi32.lib")
namespace terminal_win {
struct Handle {
 HANDLE value = nullptr;
 Handle() = default; explicit Handle(HANDLE v):value(v){}
 Handle(const Handle&)=delete; Handle& operator=(const Handle&)=delete;
 Handle(Handle&& o) noexcept:value(std::exchange(o.value,nullptr)){}
 Handle& operator=(Handle&& o) noexcept { if(this!=&o){reset();value=std::exchange(o.value,nullptr);} return *this; }
 ~Handle(){reset();} void reset(){if(value && value!=INVALID_HANDLE_VALUE)CloseHandle(value);value=nullptr;}
 operator HANDLE()const{return value;} HANDLE* put(){reset();return &value;}
};
inline void Require(bool ok){if(!ok)throw std::runtime_error("native_operation_failed");}
inline std::vector<unsigned char> TokenSid(HANDLE token){DWORD size=0;GetTokenInformation(token,TokenUser,nullptr,0,&size);Require(size>0&&size<65536);std::vector<unsigned char> bytes(size);Require(GetTokenInformation(token,TokenUser,bytes.data(),size,&size)!=0);return bytes;}
inline std::wstring CurrentSid(){Handle token;Require(OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,token.put())!=0);auto bytes=TokenSid(token);LPWSTR text=nullptr;Require(ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(bytes.data())->User.Sid,&text)!=0);std::wstring sid(text);LocalFree(text);return sid;}
inline void RequireUnelevated(){Handle token;Require(OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,token.put())!=0);TOKEN_ELEVATION elevation{};DWORD size=0;Require(GetTokenInformation(token,TokenElevation,&elevation,sizeof(elevation),&size)!=0&&!elevation.TokenIsElevated);}
inline bool SameProcessOwner(DWORD pid){
 Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,FALSE,pid)), token, own;
 if(!process.value||!OpenProcessToken(process,TOKEN_QUERY,token.put())||!OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,own.put()))return false;
 auto peer=TokenSid(token),self=TokenSid(own);DWORD a=0,b=0;
 return EqualSid(reinterpret_cast<TOKEN_USER*>(peer.data())->User.Sid,reinterpret_cast<TOKEN_USER*>(self.data())->User.Sid)&&ProcessIdToSessionId(pid,&a)&&ProcessIdToSessionId(GetCurrentProcessId(),&b)&&a==b;
}
inline Handle PrivatePipe(const std::wstring& path,DWORD flags=0){
 Require(path.rfind(L"\\\\.\\pipe\\nexting-terminal-",0)==0 && path.size()<220);
 PSECURITY_DESCRIPTOR descriptor=nullptr;auto sddl=L"D:P(A;;GA;;;"+CurrentSid()+L")";
 Require(ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(),SDDL_REVISION_1,&descriptor,nullptr)!=0);
 SECURITY_ATTRIBUTES attributes{sizeof(attributes),descriptor,FALSE};
 Handle pipe(CreateNamedPipeW(path.c_str(),PIPE_ACCESS_DUPLEX|FILE_FLAG_FIRST_PIPE_INSTANCE|flags,PIPE_TYPE_BYTE|PIPE_READMODE_BYTE|PIPE_WAIT|PIPE_REJECT_REMOTE_CLIENTS,1,65536,65536,2000,&attributes));
 LocalFree(descriptor);Require(pipe.value!=INVALID_HANDLE_VALUE);return pipe;
}
inline void VerifyPipePeer(HANDLE pipe,DWORD expectedPid){
 ULONG pid=0;Require(GetNamedPipeClientProcessId(pipe,&pid)!=0&&(!expectedPid||pid==expectedPid)&&SameProcessOwner(pid));
}
inline void AuthenticatePipe(HANDLE pipe,DWORD expectedPid){
 Require(ConnectNamedPipe(pipe,nullptr)!=0||GetLastError()==ERROR_PIPE_CONNECTED);
 VerifyPipePeer(pipe,expectedPid);
}
inline void ReadExact(HANDLE pipe,void* data,DWORD size){auto* p=static_cast<unsigned char*>(data);while(size){DWORD n=0;Require(ReadFile(pipe,p,size,&n,nullptr)!=0&&n>0);p+=n;size-=n;}}
inline void WriteExact(HANDLE pipe,const void* data,DWORD size){auto* p=static_cast<const unsigned char*>(data);while(size){DWORD n=0;Require(WriteFile(pipe,p,size,&n,nullptr)!=0&&n>0);p+=n;size-=n;}}
}
