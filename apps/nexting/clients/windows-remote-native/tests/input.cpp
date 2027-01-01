#include "../src/input.hpp"
#include <iostream>
using namespace nexting::input;
int failures = 0, checks = 0;
void check(bool ok, const char* name) { ++checks; if (!ok) { ++failures; std::cerr << "FAIL " << name << '\n'; } }
struct Recorder final : Sink {
    std::vector<INPUT> events;
    int failCount = 0;
    std::optional<Point> location = Point{-960,340};
    bool send(const INPUT& i) noexcept override { events.push_back(i); if (failCount > 0) { --failCount; return false; } return true; }
    std::optional<Point> position() noexcept override { return location; }
};
const Identity owner{"account", "session", "generation"};
const Gate approved{true,true,true,true,true};
const Display display{"left",{-1920,-200,1920,1080},1280,720};
const Rect desktop{-1920,-200,4480,1640};
nlohmann::json event(const char* kind, std::uint64_t seq = 1) {
    return {{"kind",kind},{"sequence",seq},{"inputEpoch",2},{"pressedKeys",nlohmann::json::array()},{"pressedButtons",nlohmann::json::array()},{"modifiers",0}};
}
nlohmann::json keyboard(unsigned code=0,bool down=true,std::uint64_t seq=1) {
    auto j=event("keyboard.key",seq); j["keyCode"]=code; j["isDown"]=down; return j;
}
void primitives() {
    const auto a=carbonKey(0); check(a && a->vk=='A' && a->scan==0x1e,"Carbon A mapping");
    check(carbonKey(123) && carbonKey(123)->extended && carbonKey(123)->vk==VK_LEFT,"extended arrow");
    check(carbonKey(76) && carbonKey(76)->extended,"keypad enter");
    check(carbonKey(55) && carbonKey(55)->vk==VK_LWIN,"Command maps Win");
    check(!carbonKey(0xffff) && !carbonKey(63),"unsupported Carbon/Fn explicit");
    const auto u=unicodeInputs(u"A\U0001F600"); check(u.size()==6,"UTF16 supplementary pair");
    if(u.size()==6) check(u[2].ki.wScan==0xd83d && u[4].ki.wScan==0xde00 && (u[3].ki.dwFlags & KEYEVENTF_KEYUP),"surrogates preserved");
    check(unicodeInputs(std::u16string(1,0xd800)).empty(),"unpaired surrogate rejected");
    const auto p=absolutePoint(display,640,360); check(p && p->x==-960 && p->y==340,"negative origin and DPI scale");
    const auto edge=absolutePoint(display,1,1,true); check(edge && edge->x==-1 && edge->y==879,"edge stays on selected monitor");
    const auto absolute=absoluteInput({desktop.x+desktop.width-1,desktop.y+desktop.height-1},desktop);
    check(absolute && absolute->mi.dx==65535 && absolute->mi.dy==65535 && (absolute->mi.dwFlags & MOUSEEVENTF_VIRTUALDESK),"virtual desktop corners");
    check(!absolutePoint(Display{"bad",{0,0,0,100},100,100},0,0),"invalid display");
}
void parsing() {
    auto j=keyboard(); check(parse(j.dump()).error.empty(),"Mac JSON keyboard");
    check(!parse("{").error.empty(),"malformed"); check(!parse(std::string(65537,' ')).error.empty(),"oversize");
    for (const auto& value : {nlohmann::json(-1),nlohmann::json(1.5),nlohmann::json("1")}) { auto bad=j;bad["sequence"]=value;check(!parse(bad.dump()).error.empty(),"invalid sequence"); }
    auto bad=j;bad["keyCode"]=65536;check(!parse(bad.dump()).error.empty(),"Carbon overflow");
    bad=j;bad["inputEpoch"]=maximumEpoch+1;check(!parse(bad.dump()).error.empty(),"epoch safe integer bound");
    bad=j;bad["pressedKeys"]=std::vector<std::string>(33,"a");check(!parse(bad.dump()).error.empty(),"pressed array bound");
    bad=j;bad.erase("modifiers");check(!parse(bad.dump()).error.empty(),"required Mac modifiers");
    bad=j;bad["modifiers"]={{"rawValue",3}};check(parse(bad.dump()).event && parse(bad.dump()).event->modifiers==3,"legacy object modifiers");
    bad=j;bad["modifiers"]="3";check(!parse(bad.dump()).error.empty(),"string modifiers rejected");
    bad=event("pointer.absolute");bad["positionX"]=10;bad["positionY"]=10;bad["normalizedX"]=0.5;check(!parse(bad.dump()).error.empty(),"coordinate pair");
    bad["normalizedY"]=2;check(!parse(bad.dump()).error.empty(),"normalized range");
    bad["normalizedY"]=0.5;check(parse(bad.dump()).error.empty(),"normalized positions");
    check(!parse("{\"kind\":\"keyboard.key\",\"kind\":\"keyboard.text\"}").error.empty(),"duplicate fields");
    check(!parse(std::string(50,'[')+std::string(50,']')).error.empty(),"depth bound");
    bad=event("keyboard.text");bad["text"]=std::string(4097,'a');check(!parse(bad.dump()).error.empty(),"text byte bound");
    bad=event("display.select");bad["displayId"]="left";check(parse(bad.dump()).error=="unsupported_kind","noninjectable display explicit");
}
void scopesAndLedger() {
    Recorder sink;Session session(owner,sink);
    auto j=keyboard(); check(!session.apply(j.dump(),owner).accepted && sink.events.empty(),"unbound drop");
    check(!session.begin(2,display,desktop,Gate{}),"unapproved begin");
    check(session.begin(2,display,desktop,approved),"approved begin");
    check(sink.events.empty(),"begin never injects");
    check(!session.apply(j.dump(),Identity{"other","session","generation"}).accepted,"account fence");
    check(!session.apply(j.dump(),Identity{"account","other","generation"}).accepted,"session fence");
    check(!session.apply(j.dump(),Identity{"account","session","old"}).accepted,"generation fence");
    auto bad=j;bad.erase("inputEpoch");check(!session.apply(bad.dump(),owner).accepted,"unscoped epoch");
    bad=j;bad["inputEpoch"]=1;check(!session.apply(bad.dump(),owner).accepted,"stale epoch");
    bad=j;bad["generation"]="old";check(!session.apply(bad.dump(),owner).accepted,"wire generation fence");
    bad=j;bad["keyCode"]=63;check(session.apply(bad.dump(),owner).error=="unsupported_key","unsupported key result");
    check(sink.events.empty(),"rejections never inject");
    check(session.apply(j.dump(),owner).accepted && sink.events.size()==1,"key press");
    check(!session.apply(j.dump(),owner).accepted && sink.events.size()==1,"duplicate sequence");
    auto motion=event("pointer.move",1);motion["deltaX"]=10;motion["deltaY"]=0;
    check(session.apply(motion.dump(),owner).accepted,"separate motion sequence");
    auto button=event("pointer.button",2);button["button"]="left";button["isDown"]=true;
    check(session.apply(button.dump(),owner).accepted,"button press");
    const auto before=sink.events.size(); session.setGate(Gate{});
    check(sink.events.size()>=before+2 && session.pendingReleases()==0,"gate loss releases key and button");
    check(!session.apply(keyboard(0,false,3).dump(),owner).accepted,"media loss blocks new input");
    check(!session.begin(2,display,desktop,approved),"same epoch cannot reopen");
    check(session.begin(3,display,desktop,approved),"new epoch explicit reopen");
    auto next=keyboard();next["inputEpoch"]=3;check(session.apply(next.dump(),owner).accepted,"epoch resets sequence");
    session.stop(); check(session.pendingReleases()==0,"stop releases");
    check(!session.begin(4,display,desktop,approved),"stopped instance cannot rebind account");
}
void modifiersTextAndFailure() {
    Recorder sink; Session session(owner,sink);session.begin(2,display,desktop,approved);
    auto j=keyboard();j["modifiers"]=3;
    check(session.apply(j.dump(),owner).accepted && sink.events.size()==3,"shift control chord presses");
    check(session.apply(keyboard(0,false,2).dump(),owner).accepted && sink.events.size()==6,"chord releases modifiers");
    if (sink.events.size()==6) check(sink.events[3].ki.wScan==0x1e,"key up precedes chord modifier release");
    j=keyboard(0,true,3);j["modifiers"]=16;
    check(session.apply(j.dump(),owner).error=="unsupported_modifiers","caps state cannot be inferred");
    auto text=event("keyboard.text",3);text["text"]="\xE4\xB8\xAD\xF0\x9F\x98\x80";
    const auto before=sink.events.size();check(session.apply(text.dump(),owner).accepted && sink.events.size()==before+6,"UTF8 CJK and emoji injection builder");
    j=keyboard(0,true,4);sink.failCount=2;
    check(!session.apply(j.dump(),owner).accepted && session.pendingReleases()==1,"failed press and failed release retained");
    session.invalidate();check(session.pendingReleases()==0,"release retries independent of active gate");
    check(!session.apply(keyboard(1,true,5).dump(),owner).accepted,"injection failure invalidates");
    Recorder releaseSink;
    { Session scoped(owner,releaseSink);scoped.begin(2,display,desktop,approved);scoped.apply(keyboard().dump(),owner); }
    check(releaseSink.events.size()==2 && (releaseSink.events.back().ki.dwFlags & KEYEVENTF_KEYUP),"RAII release");
}
void extraLifecycleAndMotion() {
    Recorder sink;Session session(owner,sink);session.begin(2,display,desktop,approved);
    session.apply(keyboard().dump(),owner);
    check(!session.begin(3,display,desktop,Gate{}) && session.pendingReleases()==0,"denied reconfiguration releases existing input");
    check(!session.apply(keyboard(1,true,2).dump(),owner).accepted,"denied reconfiguration invalidates");
    Recorder motionSink;Session motion(owner,motionSink);motion.begin(2,display,desktop,approved);
    auto j=event("pointer.move",1);j["deltaX"]=10;j["deltaY"]=0;j["motionX"]=10;j["motionY"]=0;
    check(motion.apply(j.dump(),owner).accepted,"first cumulative sample");
    j["sequence"]=3;j["motionX"]=40;
    check(motion.apply(j.dump(),owner).accepted,"lost motion sample recovered");
    const auto expected=absoluteInput({-915,340},desktop);
    check(motionSink.events.size()==2 && motionSink.events.back().mi.dx==expected->mi.dx,"cumulative delta spans missed packet");
    j["sequence"]=2;check(!motion.apply(j.dump(),owner).accepted,"out of order motion discarded");
    auto scroll=event("pointer.scroll",4);scroll["deltaX"]=0;scroll["deltaY"]=20;
    check(motion.apply(scroll.dump(),owner).accepted && motionSink.events.back().mi.mouseData==120,"Mac 20-point wheel step to Windows notch");
    Recorder scrollSink;Session scrolling(owner,scrollSink);scrolling.begin(2,display,desktop,approved);
    auto total=event("pointer.scroll",1);total["deltaX"]=0;total["deltaY"]=20;total["motionX"]=0;total["motionY"]=20;
    check(scrolling.apply(total.dump(),owner).accepted && scrollSink.events.back().mi.mouseData==120,"first scroll total uses its own step");
    total["sequence"]=3;total["motionY"]=60;
    check(scrolling.apply(total.dump(),owner).accepted && scrollSink.events.back().mi.mouseData==240,"lost scroll step made up by the next total");
    const auto scrolled=scrollSink.events.size();total["sequence"]=4;
    check(scrolling.apply(total.dump(),owner).accepted && scrollSink.events.size()==scrolled,"repeated scroll total adds nothing");
    auto release=event("input.releasedState",1);release["generation"]="generation";
    check(motion.apply(release.dump(),owner).accepted,"release snapshot reliable lane");
    release["sequence"]=2;release["generation"]="wrong";
    check(!motion.apply(release.dump(),owner).accepted,"release snapshot generation scoped");
    Recorder boundedSink;Session bounded(owner,boundedSink);bounded.begin(2,display,desktop,approved);
    scroll["sequence"]=1;scroll["deltaY"]=1000000000;
    check(bounded.apply(scroll.dump(),owner).accepted,"oversized finite wheel motion safely clamped");
    const auto count=boundedSink.events.size();scroll["sequence"]=2;scroll["deltaY"]=0;
    check(bounded.apply(scroll.dump(),owner).accepted && boundedSink.events.size()==count,"clamped wheel cannot leave delayed scroll backlog");
    for (int missing=0;missing<4;++missing) {
        Recorder gateSink;Session gated(owner,gateSink);Gate gate=approved;
        if(missing==0) gate.viewApproved=false;
        if(missing==1) gate.inputApproved=false;
        if(missing==2) gate.mediaReady=false;
        if(missing==3) gate.interactiveDesktop=false;
        check(!gated.begin(2,display,desktop,gate) && gateSink.events.empty(),"each approval/media/desktop gate required");
    }
    // Presentation stays controller-local; its compatibility field cannot
    // substitute for any of the four host gates checked above.
    Recorder localSink;Session local(owner,localSink);Gate localGate=approved;
    localGate.framePresented=false;
    check(local.begin(2,display,desktop,localGate) && localSink.events.empty(),"host readiness does not require controller presentation proof");
    check(local.apply(keyboard().dump(),owner).accepted && localSink.events.size()==1,"authorized host input works with controller-local presentation");
}
void keyUpIgnoresModifierMetadata() {
    for (unsigned modifiers : {16U,32U}) {
        Recorder sink;Session session(owner,sink);
        session.begin(2,display,desktop,approved);
        const auto down=session.apply(keyboard().dump(),owner);
        auto up=keyboard(0,false,2);up["modifiers"]=modifiers;
        const auto released=session.apply(up.dump(),owner);
        check(down.accepted && released.accepted && session.pendingReleases()==0 && sink.events.size()==2
            && sink.events.back().ki.wScan==0x1e && (sink.events.back().ki.dwFlags & KEYEVENTF_KEYUP),
            modifiers==16 ? "held key up ignores caps metadata" : "held key up ignores Fn metadata");
    }
}
void buttonReleaseCoordinates() {
    for (bool normalized : {false,true}) {
        Recorder sink;Session session(owner,sink);session.begin(2,display,desktop,approved);
        auto down=event("pointer.button",1);down["button"]="left";down["isDown"]=true;down["positionX"]=0;down["positionY"]=0;
        session.apply(down.dump(),owner);
        auto up=down;up["sequence"]=2;up["isDown"]=false;up["positionX"]=640;up["positionY"]=360;
        if(normalized) { up["normalizedX"]=0.75;up["normalizedY"]=0.25; }
        const auto endpoint=normalized ? absolutePoint(display,0.75,0.25,true) : absolutePoint(display,640,360);
        const auto expected=absoluteInput(*endpoint,desktop);
        const auto result=session.apply(up.dump(),owner);
        const auto& last=sink.events.back();
        check(result.accepted && session.pendingReleases()==0 && (last.mi.dwFlags & MOUSEEVENTF_LEFTUP)
            && (last.mi.dwFlags & MOUSEEVENTF_ABSOLUTE) && (last.mi.dwFlags & MOUSEEVENTF_MOVE)
            && last.mi.dx==expected->mi.dx && last.mi.dy==expected->mi.dy,
            normalized ? "normalized button release endpoint preserved" : "pixel button release endpoint preserved");
    }
    Recorder sink;Session session(owner,sink);session.begin(2,display,desktop,approved);
    auto down=event("pointer.button",1);down["button"]="right";down["isDown"]=true;session.apply(down.dump(),owner);
    auto up=down;up["sequence"]=2;up["isDown"]=false;up["positionX"]=640;up["positionY"]=360;
    sink.failCount=2;
    check(!session.apply(up.dump(),owner).accepted && session.pendingReleases()==1,"failed positioned release stays in ledger");
    session.invalidate();check(session.pendingReleases()==0,"failed positioned release retry clears ledger");
}
int main() { primitives();parsing();scopesAndLedger();modifiersTextAndFailure();extraLifecycleAndMotion();keyUpIgnoresModifierMetadata();buttonReleaseCoordinates();std::cout << checks << " checks; " << failures << " failures (recorder only)\n";return failures==0 ? 0 : 1; }
