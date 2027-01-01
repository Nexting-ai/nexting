#include "conpty.hpp"

#include "bootstrap.hpp"
#include "json.hpp"
#include <atomic>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <iostream>
#include <future>
using namespace terminal_win;
using Json=nlohmann::json;
static uint32_t U32(const unsigned char* p){return(uint32_t(p[0])<<24)|(uint32_t(p[1])<<16)|(uint32_t(p[2])<<8)|p[3];}
static void Put32(std::vector<unsigned char>& v,uint32_t n){v.push_back(static_cast<unsigned char>(n>>24));v.push_back(static_cast<unsigned char>(n>>16));v.push_back(static_cast<unsigned char>(n>>8));v.push_back(static_cast<unsigned char>(n));}
static std::string Utf8(const std::wstring& s){int n=WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,s.data(),static_cast<int>(s.size()),nullptr,0,nullptr,nullptr);Require(n>0);std::string v(n,0);Require(WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,s.data(),static_cast<int>(s.size()),v.data(),n,nullptr,nullptr)>0);return v;}
static std::wstring Wide(const std::string& s){int n=MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,s.data(),static_cast<int>(s.size()),nullptr,0);Require(n>0);std::wstring v(n,0);Require(MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,s.data(),static_cast<int>(s.size()),v.data(),n)>0);return v;}
struct Outbox {
 std::mutex mutex;std::condition_variable wake;std::deque<std::vector<unsigned char>> queue;size_t bytes=0;bool closed=false;
 bool send(unsigned char type,uint32_t id,const void* data,size_t size){
  std::vector<unsigned char> frame;Put32(frame,static_cast<uint32_t>(size+5));frame.push_back(type);Put32(frame,id);auto* p=static_cast<const unsigned char*>(data);if(size)frame.insert(frame.end(),p,p+size);
  std::lock_guard<std::mutex> lock(mutex);if(closed||bytes+frame.size()>1048576)return false;bytes+=frame.size();queue.push_back(std::move(frame));wake.notify_one();return true;
 }
 void run(HANDLE pipe){for(;;){std::vector<unsigned char> frame;{std::unique_lock<std::mutex> lock(mutex);wake.wait(lock,[&]{return closed||!queue.empty();});if(queue.empty())return;frame=std::move(queue.front());queue.pop_front();bytes-=frame.size();}WriteExact(pipe,frame.data(),static_cast<DWORD>(frame.size()));}}
};
// Each direction owns an event and OVERLAPPED for the lifetime of its I/O.
class PipeOperation {
 Handle event_{CreateEventW(nullptr,TRUE,FALSE,nullptr)};
 OVERLAPPED operation_{};
public:
 PipeOperation(){Require(event_.value!=nullptr);}
 OVERLAPPED* begin(){
  Require(ResetEvent(event_)!=0);
  operation_={};operation_.hEvent=event_;
  return &operation_;
 }
 bool complete(HANDLE pipe,BOOL immediate,DWORD& count){
  return immediate!=FALSE||(GetLastError()==ERROR_IO_PENDING&&GetOverlappedResult(pipe,&operation_,&count,TRUE)!=FALSE);
 }
};
static void ConnectBroker(HANDLE pipe){
 PipeOperation connect;
 DWORD count=0;
 const BOOL connected=ConnectNamedPipe(pipe,connect.begin());
 if(!connected&&GetLastError()==ERROR_PIPE_CONNECTED)return;
 Require(connect.complete(pipe,connected,count));
}
static void RunBroker(HANDLE pipe){
 ConnectBroker(pipe);
 VerifyPipePeer(pipe,0);
 // A synchronous pending read on this handle used to block the reply.
 // Overlapped operations allow full duplex even while the client waits.
 PipeOperation read,write;
 std::thread inbound([&]{
  try{
   unsigned char bytes[16384];
   for(;;){
    DWORD count=0;
    const BOOL immediate=ReadFile(pipe,bytes,sizeof(bytes),&count,read.begin());
    if(!read.complete(pipe,immediate,count)||!count)break;
    WriteExact(GetStdHandle(STD_OUTPUT_HANDLE),bytes,count);
   }
  }catch(...){}
  ExitProcess(0);
 });
 try{
  unsigned char bytes[16384];
  for(;;){
   DWORD count=0;
   if(!ReadFile(GetStdHandle(STD_INPUT_HANDLE),bytes,sizeof(bytes),&count,nullptr)||!count)break;
   DWORD offset=0;
   while(offset<count){
    DWORD written=0;
    const BOOL immediate=WriteFile(pipe,bytes+offset,count-offset,&written,write.begin());
    Require(write.complete(pipe,immediate,written)&&written>0);
    offset+=written;
   }
  }
 }catch(...){}
 // This broker owns no Jobs. Process exit cancels any pending inbound I/O
 // and also releases a blocked stdout write when the manager is gone.
 ExitProcess(0);
}
int main(){
 // Bootstrap travels through an inherited private pipe, never argv/env. stdout
 // contains only readiness and binary protocol; stderr never contains content.
 try{
  Require(GetFileType(GetStdHandle(STD_INPUT_HANDLE))==FILE_TYPE_PIPE);
    auto boot = ReadBootstrapRecord([] {
      char byte = 0;
      ReadExact(GetStdHandle(STD_INPUT_HANDLE), &byte, 1);
      return byte;
    });
    const auto config = ParseBootstrap(boot);
    const auto &path = config.path;
    const auto &nonce = config.nonce;
    const DWORD parent = static_cast<DWORD>(config.parent_pid);
    Require(SameProcessOwner(parent));
  Handle owner(OpenProcess(SYNCHRONIZE,FALSE,parent));Require(owner.value!=nullptr);RequireUnelevated();
    const bool broker = config.is_broker();
  auto pipe=PrivatePipe(Wide(path),broker?FILE_FLAG_OVERLAPPED:0);
  const auto ready=Json{{"type","listening"},{"sid",Utf8(CurrentSid())}}.dump()+"\n";WriteExact(GetStdHandle(STD_OUTPUT_HANDLE),ready.data(),static_cast<DWORD>(ready.size()));
  // Parent death closes our Job through process teardown; RTC disconnect does not.
  std::thread([owner=std::move(owner)]()mutable{WaitForSingleObject(owner,INFINITE);ExitProcess(3);}).detach();
  if(broker) RunBroker(pipe);
  AuthenticatePipe(pipe,parent);char proof[64];ReadExact(pipe,proof,64);unsigned difference=0;for(size_t i=0;i<64;i++)difference|=static_cast<unsigned char>(proof[i]^nonce[i]);SecureZeroMemory(proof,sizeof(proof));Require(difference==0);SecureZeroMemory(boot.data(),boot.size());
    ConPty pty(config.cols(), config.rows());
  Outbox outgoing;std::atomic<bool> paused{false},done{false},failed{false},draining{false},outputEnded{false};std::atomic<DWORD> outputCredit{65536};
  std::mutex inputMutex;std::condition_variable inputWake;std::deque<std::pair<uint32_t,std::vector<unsigned char>>> inputs;size_t inputBytes=0;
  const auto info=Json{{"pid",pty.pid()},{"shell",Utf8(pty.shell())},{"sid",Utf8(CurrentSid())}}.dump();Require(outgoing.send(0x80,0,info.data(),info.size()));
  std::thread writer([&]{try{outgoing.run(pipe);}catch(...){failed=true;CancelSynchronousIo(GetCurrentThread());}});
  std::thread reader([&]{try{unsigned char bytes[16384];while(!done){if(!draining&&(paused||outputCredit.load()==0)){Sleep(5);continue;}DWORD count=0;const DWORD limit=draining?DWORD(sizeof(bytes)):(std::min)(DWORD(sizeof(bytes)),outputCredit.load());if(!ReadFile(pty.output(),bytes,limit,&count,nullptr)||!count)break;if(draining)continue;outputCredit.fetch_sub(count);while(!done&&!outgoing.send(0x81,0,bytes,count))Sleep(5);}outputEnded=true;}catch(...){failed=true;outputEnded=true;}});
  std::thread input([&]{try{for(;;){std::vector<unsigned char> data;uint32_t id=0;{std::unique_lock<std::mutex> lock(inputMutex);inputWake.wait(lock,[&]{return done||!inputs.empty();});if(done)return;id=inputs.front().first;data=std::move(inputs.front().second);inputs.pop_front();inputBytes-=data.size();}pty.write(data.data(),static_cast<DWORD>(data.size()));const unsigned char delivered=1;Require(outgoing.send(0x80,id,&delivered,1));}}catch(...){failed=true;}});
  bool exitSent=false;DWORD rootExit=0;std::future<void> naturalClose;
  try{while(!failed){DWORD available=0;Require(PeekNamedPipe(pipe,nullptr,0,nullptr,&available,nullptr)!=0);
    if(!naturalClose.valid()&&!exitSent&&pty.exited(rootExit))naturalClose=std::async(std::launch::async,[&]{pty.stop(5000);pty.closeConsole();});
    if(!exitSent&&outputEnded&&naturalClose.valid()&&naturalClose.wait_for(std::chrono::milliseconds(0))==std::future_status::ready){naturalClose.get();std::vector<unsigned char> payload;Put32(payload,rootExit);Require(outgoing.send(0x82,0,payload.data(),payload.size()));exitSent=true;}
    if(available<4){Sleep(5);continue;}unsigned char prefix[4];ReadExact(pipe,prefix,4);auto length=U32(prefix);Require(length>=5&&length<=65541);std::vector<unsigned char> frame(length);ReadExact(pipe,frame.data(),length);const auto type=frame[0];const auto id=U32(frame.data()+1);auto* payload=frame.data()+5;const size_t size=length-5;bool ok=true;
    try{switch(type){
     case 1:Require(size==0);pty.activate();break;
     case 2:{Require(size>0);std::lock_guard<std::mutex> lock(inputMutex);Require(inputBytes+size<=65536);inputBytes+=size;inputs.emplace_back(id,std::vector<unsigned char>(payload,payload+size));inputWake.notify_one();break;}
     case 3:Require(size==4&&!naturalClose.valid()&&!exitSent);pty.resize(static_cast<short>((payload[0]<<8)|payload[1]),static_cast<short>((payload[2]<<8)|payload[3]));break;
     case 4:Require(size==0);paused=true;break;
     case 5:Require(size==0);paused=false;break;
     case 6:Require(size==4);ok=pty.stop(U32(payload));break;
     case 7:Require(size==4);{const auto credit=U32(payload);Require(credit<=65536&&outputCredit.load()<=65536-credit);outputCredit.fetch_add(credit);}break;
     default:Require(false);
    }}catch(...){ok=false;}
    if(type!=2||!ok){const unsigned char result=ok?1:0;Require(outgoing.send(0x80,id,&result,1));}
   }}catch(...){ }
  paused=false;pty.stop(5000);draining=true;
  // ClosePseudoConsole can synchronously flush; keep its output reader alive.
  // A blocked OS flush is a crash/cleanup boundary, never a confirmed receipt.
  std::atomic<bool> cleanupFinished{false};
  std::thread cleanupWatch([&]{for(int i=0;i<500&&!cleanupFinished;i++)Sleep(10);if(!cleanupFinished)ExitProcess(3);});
  if(naturalClose.valid())naturalClose.get();else pty.closeConsole();done=true;inputWake.notify_all();CancelSynchronousIo(input.native_handle());CancelSynchronousIo(reader.native_handle());
  {std::lock_guard<std::mutex> lock(outgoing.mutex);outgoing.closed=true;outgoing.queue.clear();}outgoing.wake.notify_all();CancelSynchronousIo(writer.native_handle());
  input.join();reader.join();writer.join();cleanupFinished=true;cleanupWatch.join();return 0;
 }catch(...){return 2;}
}
