#include "../src/terminal_protocol.hpp"
#include "../src/terminal_buffer.hpp"
#include <fstream>
#include <iostream>
#include <functional>
using namespace nexting::terminal;
static void Reject(const std::function<void()>& fn){bool rejected=false;try{fn();}catch(...){rejected=true;}Check(rejected);}
static Json Load(const std::string& path){std::ifstream input(path);Check(input.good());return Json::parse(input);}
int main(int argc,char** argv){try{
 Check(argc==2);const std::string root=argv[1];const auto vectors=Load(root+"/wire-v1.json");size_t tested=0;
 Check(Schemas()==Load(root+"/header.schema.json"));
 Check(Json::parse(kAdmissionSchema)==Load(root+"/admission.schema.json"));
 for(const auto& row:vectors){auto bytes=Unhex(row["frameHex"].get<std::string>());const auto channel=OutputType(row["header"]["type"].get<std::string>())?kOutput:kControl;auto decoded=Decode(bytes,channel);Check(decoded.header==row["header"]);Check(Hex(decoded.payload)==row["payloadHex"]);Check(Decode(Encode(decoded.header,decoded.payload),channel).header==decoded.header);++tested;}
 for(const auto* name:{"admission-v1.json","native-only-v1.json"}){const auto row=Load(root+"/"+name);auto decoded=Decode(Unhex(row["frameHex"].get<std::string>()),kControl);Check(decoded.header==row["header"]);++tested;}
 const auto admission=Load(root+"/admission-v1.json");auto frame=Unhex(admission["frameHex"].get<std::string>());
 Reject([&]{Decode(frame,kOutput);});Reject([&]{Decode(frame+"x",kControl);});Reject([&]{Parse("{\"v\":1,\"v\":1}");});Reject([&]{Codepoints(std::string("\xc0\xaf",2));});Reject([&]{Codepoints(std::string("\xed\xa0\x80",3));});Reject([&]{Codepoints(std::string("\xf4\x90\x80\x80",4));});
 auto header=vectors[0]["header"];header["extra"]=true;Reject([&]{Validate(header);});header.erase("extra");header["policyVersion"]="18446744073709551616";Reject([&]{Validate(header);});
 auto common=vectors[0]["header"];for(const auto* key:{"profileId","cols","rows"})common.erase(key);
 common["type"]="list";common["cursor"]="cursor-2";Validate(common);common.erase("cursor");common["type"]="listed";common["sessions"]=Json::array();common["nextCursor"]="cursor-3";Validate(common);++tested;
 common.erase("sessions");common.erase("nextCursor");common["type"]="rename";common["ptyId"]="p1";common["name"]="中文名称";Validate(common);common["name"]="bad\nname";Reject([&]{Validate(common);});
 common.erase("name");common["type"]="authChallenge";common["purpose"]="access";common["challengeId"]="c1";common["lockEpoch"]="1";common["expiresAt"]="200";Reject([&]{Validate(common);});common.erase("ptyId");Validate(common);common["purpose"]="takeover";Reject([&]{Validate(common);});
 auto mismatch=vectors[0]["header"];auto trusted=mismatch;trusted["transportId"]="other";Reject([&]{Context(mismatch,trusted);});
 // Model a full snapshot+delta burst before either receiver drains. This
 // must pass both RTC and hex-encoded stdout budgets, unlike 128/64 caps.
 size_t wire=0,lines=0;const size_t chunks=9*1024*1024/8192;
 for(size_t i=0;i<chunks;i++){const size_t bytes=8192+4096;
   Check(QueueFits(wire,i,bytes,kTerminalInboxBytes,kTerminalInboxFrames));wire+=bytes;
   Check(QueueFits(lines,i,2*bytes+1024,kTerminalStdoutBytes,kTerminalStdoutFrames));lines+=2*bytes+1024;
 }
 Check(!QueueFits(kTerminalInboxBytes,0,1,kTerminalInboxBytes,kTerminalInboxFrames));
 Check(!QueueFits(0,kTerminalInboxFrames,1,kTerminalInboxBytes,kTerminalInboxFrames));
 Check(!QueueFits(static_cast<size_t>(-1),0,1,kTerminalInboxBytes,kTerminalInboxFrames));
 std::cout<<"{\"fixtureFrames\":"<<tested<<",\"rejectionCases\":12,\"snapshotBurstFrames\":1152,\"queueBoundaryCases\":3,\"passed\":true}\n";return 0;
 }catch(const std::exception& e){std::cerr<<"terminal_protocol_test_failed: "<<e.what()<<'\n';return 1;}}
