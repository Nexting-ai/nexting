#include "../src/host_input.hpp"
#include <iostream>
#include "fixtures/swift_input.hpp"
using namespace nexting::host_input;
using namespace nexting::input;
int failures=0, checks=0;
void check(bool ok,const char* name){++checks;if(!ok){++failures;std::cerr<<"FAIL "<<name<<'\n';}}
struct Recorder final : Sink { std::vector<INPUT> events; std::optional<Point> point=Point{0,0}; int failCount=0; bool send(const INPUT& i) noexcept override { events.push_back(i); if (failCount>0) { --failCount; return false; } return true; } std::optional<Point> position() noexcept override{return point;} };
nlohmann::json base(const char* kind,uint64_t seq=1){return {{"kind",kind},{"sequence",seq},{"inputEpoch",7},{"pressedKeys",nlohmann::json::array()},{"pressedButtons",nlohmann::json::array()},{"modifiers",0}};}
void originalCoverage(){
 Identity id{"account","session","generation"};
 HostInputConfig cfg{id,7,{"display",{0,0,1920,1080},1920,1080},{0,0,1920,1080},{true,true,true,true,true}};
 Recorder sink; std::vector<std::string> sent;
 HostInputAdapter adapter(cfg,sink,[&](std::string text){sent.push_back(std::move(text));});
 check(!adapter.ready(),"initially unavailable");
 adapter.channelState("control",true); check(!adapter.ready(),"control alone does not enable");
 adapter.channelState("motion",true); check(adapter.ready(),"both channels enable input"); check(sent.size()==1 && sent.back().find("controlReady")!=std::string::npos,"control ready receipt");
 auto key=base("keyboard.key"); key["keyCode"]=0; key["isDown"]=true;
  check(adapter.message("control",key.dump(),false),"reliable input accepted"); check(sink.events.size()==1,"reliable input reaches sink");
  check(!adapter.message("control",key.dump(),false),"duplicate sequence rejected");
 auto move=base("pointer.move"); move["deltaX"]=3;move["deltaY"]=2;
  check(adapter.message("motion",move.dump(),false),"motion input accepted");
  check(!adapter.message("control",move.dump(),false),"motion event rejected on reliable channel");
  check(!adapter.message("motion",key.dump(),false),"reliable event rejected on motion channel");
 check(!adapter.message("unknown",move.dump(),false),"unknown channel rejected");
 check(!adapter.message("control",std::string(65537,'x'),false),"oversized channel data rejected");
 adapter.peerLost(); check(!adapter.ready(),"peer loss disables input"); check(sink.events.size()>=2 && (sink.events.back().ki.dwFlags&KEYEVENTF_KEYUP),"peer loss releases held key");
 check(sent.size()==2 && sent.back().find("controlUnavailable")!=std::string::npos,"peer loss emits unavailable receipt");
 Recorder secondSink; std::vector<std::string> secondSent; HostInputAdapter second(cfg,secondSink,[&](std::string text){secondSent.push_back(std::move(text));});
 second.channelState("control",true);second.channelState("motion",true); auto unavailable=base("keyboard.key"); unavailable["keyCode"]=63;unavailable["isDown"]=true; check(!second.message("control",unavailable.dump(),false),"unsupported key rejected");
 second.stop(); check(!second.ready(),"stop closes input");

}

HostInputConfig config() {
 return {{"account","session","generation"},7,{"display",{0,0,1920,1080},1920,1080},
         {0,0,1920,1080},{true,true,true,false,true}};
}
struct Fixture {
 Recorder sink;
 std::vector<std::string> statuses;
 HostInputAdapter adapter{config(),sink,[this](std::string status){statuses.push_back(std::move(status));}};
 void open() { adapter.channelState("control",true); adapter.channelState("motion",true); }
};
std::vector<DWORD> buttonTransitions(const Recorder& sink) {
 std::vector<DWORD> flags;
 constexpr DWORD buttons=MOUSEEVENTF_LEFTDOWN|MOUSEEVENTF_LEFTUP|MOUSEEVENTF_RIGHTDOWN|MOUSEEVENTF_RIGHTUP;
 for (const auto& event:sink.events) if (event.type==INPUT_MOUSE && (event.mi.dwFlags&buttons)) flags.push_back(event.mi.dwFlags&buttons);
 return flags;
}
bool sameMouseEvents(const std::vector<INPUT>& a,const std::vector<INPUT>& b) {
 if (a.size()!=b.size()) return false;
 for (size_t i=0;i<a.size();++i) {
  if (a[i].type!=INPUT_MOUSE || b[i].type!=INPUT_MOUSE || a[i].mi.dx!=b[i].mi.dx || a[i].mi.dy!=b[i].mi.dy ||
      a[i].mi.dwFlags!=b[i].mi.dwFlags || a[i].mi.mouseData!=b[i].mi.mouseData) return false;
 }
 return true;
}
template<size_t N>
void swiftGesture(const char* const (&events)[N],std::vector<DWORD> expected,size_t expectedInputs) {
 std::vector<INPUT> textInputs;
 for (bool binary:{false,true}) {
  Fixture f; f.open();
  for (const auto* wire:events) {
   const auto parsed=parse(wire);
   check(parsed.event.has_value(),"Swift fixture parses");
   if (!parsed.event) continue;
   check(f.adapter.message(parsed.event->motion()?"motion":"control",wire,binary),"Swift gesture accepted in either frame format");
  }
  check(f.sink.events.size()==expectedInputs,"gesture produces exact native event count");
  check(!f.sink.events.empty() && f.sink.events.front().type==INPUT_MOUSE
      && f.sink.events.front().mi.dx==16392 && f.sink.events.front().mi.dy==16399,
      "button down targets the normalized visible cursor");
  check(buttonTransitions(f.sink)==expected,"gesture preserves exact down/up order");
  if (!binary) textInputs=f.sink.events;
  else check(sameMouseEvents(textInputs,f.sink.events),"binary/text produce identical native input");
  const auto before=f.sink.events.size();
  f.adapter.stop();
  check(f.sink.events.size()==before,"completed gesture leaves no held button");
 }
}
void swiftWireGestures() {
 using namespace swift_input_fixtures;
 swiftGesture(trackpadClick,{MOUSEEVENTF_LEFTDOWN,MOUSEEVENTF_LEFTUP},3);
 swiftGesture(doubleClick,{MOUSEEVENTF_LEFTDOWN,MOUSEEVENTF_LEFTUP,MOUSEEVENTF_LEFTDOWN,MOUSEEVENTF_LEFTUP},6);
 swiftGesture(trackpadDrag,{MOUSEEVENTF_LEFTDOWN,MOUSEEVENTF_LEFTUP},4);
 swiftGesture(directTouch,{MOUSEEVENTF_LEFTDOWN,MOUSEEVENTF_LEFTUP},3);
 swiftGesture(directDrag,{MOUSEEVENTF_LEFTDOWN,MOUSEEVENTF_LEFTUP},4);
 swiftGesture(rightClick,{MOUSEEVENTF_RIGHTDOWN,MOUSEEVENTF_RIGHTUP},3);
 // Explicit normalized release must survive loss of the final disposable move.
 Fixture f; f.open();
 check(f.adapter.message("control",directDrag[0],true),"binary direct drag down");
 check(f.adapter.message("control",directDrag[2],true),"binary direct drag up without last motion");
 if (!f.sink.events.empty()) {
  const auto& up=f.sink.events.back();
  check(up.type==INPUT_MOUSE && up.mi.dwFlags==(MOUSEEVENTF_MOVE|MOUSEEVENTF_ABSOLUTE|MOUSEEVENTF_VIRTUALDESK|MOUSEEVENTF_LEFTUP)
      && up.mi.dx==49177 && up.mi.dy==49197,"release retains normalized endpoint and button up");
 } else check(false,"release retains normalized endpoint and button up");
}
void framingRejections() {
 for (bool binary:{false,true}) {
  Fixture f; f.open();
  const std::string down=swift_input_fixtures::trackpadClick[0];
  const auto reject=[&](std::string_view label,const std::string& wire,const char* name) {
   const auto count=f.sink.events.size();
   check(!f.adapter.message(label,wire,binary) && f.sink.events.size()==count,name);
  };
  reject("control","","empty rejected");
  reject("control",std::string(65537,'x'),"oversized rejected");
  reject("control","{","malformed JSON rejected");
  reject("control",std::string("\0\xff\x80",3),"arbitrary binary rejected");
  reject("control","[]","non-object rejected");
  reject("unknown",down,"unknown channel rejected");
  reject("motion",down,"button on motion rejected");
  reject("control",swift_input_fixtures::trackpadDrag[1],"motion on control rejected");
  auto bad=nlohmann::json::parse(down); bad["kind"]="file.chunk"; reject("control",bad.dump(),"non-input kind rejected");
  bad=nlohmann::json::parse(down);bad["inputEpoch"]=6;reject("control",bad.dump(),"stale epoch rejected");
  bad.erase("inputEpoch");reject("control",bad.dump(),"missing epoch rejected");
  bad=nlohmann::json::parse(down);bad["generation"]="other";reject("control",bad.dump(),"other generation rejected");
  bad=nlohmann::json::parse(down);bad["displayId"]="other";reject("control",bad.dump(),"other display rejected");
  bad=nlohmann::json::parse(down);bad["normalizedX"]=2;reject("control",bad.dump(),"invalid coordinate rejected");
  bad=nlohmann::json::parse(down);bad["modifiers"]="0";reject("control",bad.dump(),"invalid modifier type rejected");
  bad=nlohmann::json::parse(down);bad["pressedButtons"]=nlohmann::json::array({1});reject("control",bad.dump(),"invalid pressed array rejected");
  reject("control","{\"sequence\":999,"+down.substr(1),"duplicate JSON key rejected");
  bad=nlohmann::json::parse(down);nlohmann::json nested=0;
  for (int i=0;i<15;++i) nested=nlohmann::json{{"nested",nested}};
  bad["extra"]=nested;reject("control",bad.dump(),"excessive depth rejected");
  // Rejections above must not advance the valid reliable sequence.
  check(f.adapter.message("control",down,binary),"valid input after invalid traffic");
  reject("control",down,"duplicate input rejected");
  const auto count=f.sink.events.size();
  check(!f.adapter.message("control",down,!binary) && f.sink.events.size()==count,"framing change cannot bypass duplicate sequence");
  check(f.adapter.message("control",swift_input_fixtures::trackpadClick[1],binary),"valid release after rejected traffic");
 }
}
void binaryLifecycle() {
 const auto* down=swift_input_fixtures::trackpadClick[0];
 for (int end=0;end<3;++end) {
  Fixture f;
  check(!f.adapter.message("control",down,true) && f.sink.events.empty(),"binary input rejected before ready");
  f.open(); check(f.adapter.message("control",down,true),"binary press before lifecycle loss");
  if (end==0) f.adapter.peerLost();
  else if (end==1) f.adapter.stop();
  else f.adapter.setGate({});
  check(!f.adapter.ready(),"lifecycle loss closes binary input");
  check(buttonTransitions(f.sink)==std::vector<DWORD>{MOUSEEVENTF_LEFTDOWN,MOUSEEVENTF_LEFTUP},"lifecycle loss releases binary press exactly once");
  const auto count=f.sink.events.size();
  check(!f.adapter.message("control",down,true) && f.sink.events.size()==count,"late binary input cannot revive session");
 }
 Fixture f; f.open();check(f.adapter.message("control",down,true),"binary press before snapshot");
 auto release=base("input.releasedState",100);release["generation"]="generation";
 check(f.adapter.message("control",release.dump(),true),"binary released-state accepted");
 check(buttonTransitions(f.sink)==std::vector<DWORD>{MOUSEEVENTF_LEFTDOWN,MOUSEEVENTF_LEFTUP},"snapshot releases binary press");
 // Fail the up and its cleanup attempt; a later stop must retry that release.
 Fixture failed;failed.open();check(failed.adapter.message("control",down,true),"binary press before injection failure");
 failed.sink.failCount=2;
 check(!failed.adapter.message("control",swift_input_fixtures::trackpadClick[1],true) && !failed.adapter.ready(),"failed binary injection closes gate");
 check(!failed.statuses.empty() && failed.statuses.back().find("injection_failed")!=std::string::npos,"injection failure status preserved");
 const auto count=failed.sink.events.size();failed.adapter.stop();
 check(failed.sink.events.size()==count+1 && (failed.sink.events.back().mi.dwFlags&MOUSEEVENTF_LEFTUP),"failed release is retained for stop retry");
}
void epochAdvanceAfterOutage(){
 Fixture f; f.open(); check(f.adapter.ready(),"ready before outage");
 auto key=base("keyboard.key",1); key["keyCode"]=0; key["isDown"]=true;
 check(f.adapter.message("control",key.dump(),false),"input before outage");
 f.adapter.peerLost(); check(!f.adapter.ready(),"outage closes input");
 f.adapter.setGate({true,true,true,false,true}); check(!f.adapter.ready(),"a regained gate cannot reopen the old epoch");
 check(!f.adapter.advanceEpoch(7),"same epoch cannot reopen");
 check(f.adapter.advanceEpoch(8) && f.adapter.ready(),"newer epoch reopens input on still-open channels");
 check(f.statuses.back().find("controlReady")!=std::string::npos && f.statuses.back().find("\"inputEpoch\":8")!=std::string::npos,"readiness announces the newer epoch");
 auto old=base("keyboard.key",2); old["keyCode"]=0; old["isDown"]=false;
 check(!f.adapter.message("control",old.dump(),false),"input under the old epoch is rejected");
 auto fresh=base("keyboard.key",1); fresh["inputEpoch"]=8; fresh["keyCode"]=0; fresh["isDown"]=false;
 check(f.adapter.message("control",fresh.dump(),false),"input under the newer epoch is accepted");
 check(!f.adapter.advanceEpoch(8) && !f.adapter.advanceEpoch(3),"epoch never moves backwards");
 f.adapter.channelState("control",false); check(!f.adapter.advanceEpoch(9) || !f.adapter.ready(),"a really closed channel still gates input");
}
void topologyRebindAndEpochAdvance(){
 Fixture f; f.open(); check(f.adapter.ready(),"ready before topology change");
 auto key=base("keyboard.key",1); key["keyCode"]=0; key["isDown"]=true;
 check(f.adapter.message("control",key.dump(),false),"key down before topology change");
 Display nextDisplay{"display-2",{0,0,2560,1440},2560,1440};
 Rect nextDesktop{0,0,2560,1440};
 f.adapter.updateTopology(nextDisplay,nextDesktop);
 check(!f.adapter.ready(),"topology update invalidates old epoch");
 check(!f.sink.events.empty() && (f.sink.events.back().ki.dwFlags&KEYEVENTF_KEYUP),"topology update releases held key");
 f.adapter.setGate({true,true,true,false,true});
 check(!f.adapter.ready(),"regained gate alone cannot reopen old epoch after topology change");
 check(f.adapter.advanceEpoch(8) && f.adapter.ready(),"new epoch reopens input against rebound display");
 auto click=base("pointer.button",1); click["inputEpoch"]=8; click["displayId"]="display-2";
 click["button"]="left"; click["isDown"]=true; click["positionX"]=1280; click["positionY"]=720; click["normalizedX"]=0.5; click["normalizedY"]=0.5;
 check(f.adapter.message("control",click.dump(),false),"input accepted on rebound display under new epoch");
 auto oldDisplay=base("pointer.button",2); oldDisplay["inputEpoch"]=8; oldDisplay["displayId"]="display";
 oldDisplay["button"]="left"; oldDisplay["isDown"]=false;
 check(!f.adapter.message("control",oldDisplay.dump(),false),"stale displayId rejected after topology rebind");
}
void optionalChannelCloseKeepsInputReady(){
 Fixture f; f.open(); check(f.adapter.ready() && f.adapter.epochConsumed(),"ready and epoch consumed after control+motion open");
 const auto statusCount=f.statuses.size();
 for (const char* optional : {"clipboard","wallpaper","file","unknown"}) {
  f.adapter.channelState(optional,true);
  f.adapter.channelState(optional,false);
  check(f.adapter.ready(),"optional channel close keeps input ready");
 }
 check(f.statuses.size()==statusCount,"optional channel close emits no controlUnavailable");
 auto key=base("keyboard.key",1); key["keyCode"]=0; key["isDown"]=true;
 check(f.adapter.message("control",key.dump(),false),"input still accepted after optional channel closes");
}
void displaySwitchKeepsEpochAndRebindsDisplay(){
 Fixture f; f.open();
 check(f.adapter.acceptsControl(7,std::nullopt),"accepts matching epoch");
 check(f.adapter.acceptsControl(7,std::string("generation")),"accepts matching generation");
 check(!f.adapter.acceptsControl(6,std::nullopt),"rejects stale epoch");
 check(!f.adapter.acceptsControl(7,std::string("other")),"rejects mismatched generation");
 const auto statusCount=f.statuses.size();
 auto key=base("keyboard.key",1); key["keyCode"]=0; key["isDown"]=true;
 check(f.adapter.message("control",key.dump(),false),"hold key before display switch");
 Display secondDisplay{"display-2",{1920,0,1920,1080},1920,1080};
 Rect dualDesktop{0,0,3840,1080};
 check(f.adapter.switchDisplay(secondDisplay,dualDesktop),"switchDisplay succeeds on same epoch");
 check(f.adapter.ready(),"input remains ready after switchDisplay");
 check(f.statuses.size()==statusCount,"switchDisplay emits no controlUnavailable");
 check(!f.sink.events.empty() && (f.sink.events.back().ki.dwFlags&KEYEVENTF_KEYUP),"switchDisplay releases held key");
 auto click=base("pointer.button",2); click["displayId"]="display-2";
 click["button"]="left"; click["isDown"]=true; click["positionX"]=960; click["positionY"]=540; click["normalizedX"]=0.5; click["normalizedY"]=0.5;
 check(f.adapter.message("control",click.dump(),false),"input accepted on new display under same epoch");
 auto oldDisplay=base("pointer.button",3); oldDisplay["displayId"]="display";
 oldDisplay["button"]="left"; oldDisplay["isDown"]=false;
 check(!f.adapter.message("control",oldDisplay.dump(),false),"old displayId rejected after switchDisplay");
 // Invalid geometry fails closed.
 Display invalid{"bad",{9000,0,100,100},100,100};
 check(!f.adapter.switchDisplay(invalid,dualDesktop) && !f.adapter.ready(),"out-of-desktop switchDisplay fails closed");
 check(f.statuses.size()>statusCount && f.statuses.back().find("controlUnavailable")!=std::string::npos,"failed switchDisplay emits controlUnavailable");
}
int main() {
 epochAdvanceAfterOutage();
 topologyRebindAndEpochAdvance();
 optionalChannelCloseKeepsInputReady();
 displaySwitchKeepsEpochAndRebindsDisplay();
 originalCoverage();swiftWireGestures();framingRejections();binaryLifecycle();
 std::cout<<checks<<" checks; "<<failures<<" failures (recorder only)\n";return failures?1:0;
}
