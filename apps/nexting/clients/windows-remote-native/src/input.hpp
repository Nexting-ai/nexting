#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <json.hpp>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <map>
#include <optional>
#include <set>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

// Input foundation shared by the native worker's bounded data-channel adapter.
namespace nexting::input {
constexpr std::uint64_t maximumEpoch = 9007199254740991ULL;
struct Key { WORD vk; WORD scan; bool extended; };
struct Point { double x, y; };
struct Rect { double x, y, width, height; };
// physical is the selected monitor's unvirtualized desktop pixel rectangle.
// encoded sizes are the input canvas advertised to the controller, not CSS/DIPs.
struct Display { std::string id; Rect physical; double encodedWidth, encodedHeight; };
inline std::optional<Key> carbonKey(unsigned code) {
    struct Entry { unsigned carbon; WORD vk, scan; bool extended; };
    static constexpr Entry table[] = {
        {0,'A',0x1e,false},{1,'S',0x1f,false},{2,'D',0x20,false},{3,'F',0x21,false},
        {4,'H',0x23,false},{5,'G',0x22,false},{6,'Z',0x2c,false},{7,'X',0x2d,false},
        {8,'C',0x2e,false},{9,'V',0x2f,false},{11,'B',0x30,false},{12,'Q',0x10,false},
        {13,'W',0x11,false},{14,'E',0x12,false},{15,'R',0x13,false},{16,'Y',0x15,false},
        {17,'T',0x14,false},{18,'1',0x02,false},{19,'2',0x03,false},{20,'3',0x04,false},
        {21,'4',0x05,false},{22,'6',0x07,false},{23,'5',0x06,false},{24,VK_OEM_PLUS,0x0d,false},
        {25,'9',0x0a,false},{26,'7',0x08,false},{27,VK_OEM_MINUS,0x0c,false},{28,'8',0x09,false},
        {29,'0',0x0b,false},{30,VK_OEM_6,0x1b,false},{31,'O',0x18,false},{32,'U',0x16,false},
        {33,VK_OEM_4,0x1a,false},{34,'I',0x17,false},{35,'P',0x19,false},{36,VK_RETURN,0x1c,false},
        {37,'L',0x26,false},{38,'J',0x24,false},{39,VK_OEM_7,0x28,false},{40,'K',0x25,false},
        {41,VK_OEM_1,0x27,false},{42,VK_OEM_5,0x2b,false},{43,VK_OEM_COMMA,0x33,false},
        {44,VK_OEM_2,0x35,false},{45,'N',0x31,false},{46,'M',0x32,false},{47,VK_OEM_PERIOD,0x34,false},
        {48,VK_TAB,0x0f,false},{49,VK_SPACE,0x39,false},{50,VK_OEM_3,0x29,false},{51,VK_BACK,0x0e,false},
        {53,VK_ESCAPE,0x01,false},{54,VK_RWIN,0x5c,true},{55,VK_LWIN,0x5b,true},
        {56,VK_LSHIFT,0x2a,false},{57,VK_CAPITAL,0x3a,false},{58,VK_LMENU,0x38,false},
        {59,VK_LCONTROL,0x1d,false},{60,VK_RSHIFT,0x36,false},{61,VK_RMENU,0x38,true},
        {62,VK_RCONTROL,0x1d,true},{65,VK_DECIMAL,0x53,false},{67,VK_MULTIPLY,0x37,false},
        {69,VK_ADD,0x4e,false},{71,VK_NUMLOCK,0x45,true},{75,VK_DIVIDE,0x35,true},
        {76,VK_RETURN,0x1c,true},{78,VK_SUBTRACT,0x4a,false},{82,VK_NUMPAD0,0x52,false},
        {83,VK_NUMPAD1,0x4f,false},{84,VK_NUMPAD2,0x50,false},{85,VK_NUMPAD3,0x51,false},
        {86,VK_NUMPAD4,0x4b,false},{87,VK_NUMPAD5,0x4c,false},{88,VK_NUMPAD6,0x4d,false},
        {89,VK_NUMPAD7,0x47,false},{91,VK_NUMPAD8,0x48,false},{92,VK_NUMPAD9,0x49,false},
        {122,VK_F1,0x3b,false},{120,VK_F2,0x3c,false},{99,VK_F3,0x3d,false},
        {118,VK_F4,0x3e,false},{96,VK_F5,0x3f,false},{97,VK_F6,0x40,false},
        {98,VK_F7,0x41,false},{100,VK_F8,0x42,false},{101,VK_F9,0x43,false},
        {109,VK_F10,0x44,false},{103,VK_F11,0x57,false},{111,VK_F12,0x58,false},
        {105,VK_F13,0,false},{107,VK_F14,0,false},{113,VK_F15,0,false},
        {106,VK_F16,0,false},{64,VK_F17,0,false},{79,VK_F18,0,false},{80,VK_F19,0,false},{90,VK_F20,0,false},
        {114,VK_INSERT,0x52,true},{115,VK_HOME,0x47,true},{116,VK_PRIOR,0x49,true},
        {117,VK_DELETE,0x53,true},{119,VK_END,0x4f,true},{121,VK_NEXT,0x51,true},
        {123,VK_LEFT,0x4b,true},{124,VK_RIGHT,0x4d,true},{125,VK_DOWN,0x50,true},{126,VK_UP,0x48,true}
    };
    for (const auto& k : table) if (k.carbon == code) return Key{k.vk,k.scan,k.extended};
    return {};
}
inline INPUT keyInput(Key key, bool down) {
    INPUT result{}; result.type = INPUT_KEYBOARD;
    result.ki.wVk = key.scan ? 0 : key.vk;
    result.ki.wScan = key.scan;
    result.ki.dwFlags = (key.scan ? KEYEVENTF_SCANCODE : 0) | (key.extended ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP);
    return result;
}
inline std::vector<INPUT> unicodeInputs(const std::u16string& text) {
    if (text.size() > 4096) return {};
    std::vector<INPUT> result;
    for (std::size_t i = 0; i < text.size(); ++i) {
        const auto ch = text[i];
        if (ch >= 0xd800 && ch <= 0xdbff) {
            if (i + 1 == text.size() || text[i+1] < 0xdc00 || text[i+1] > 0xdfff) return {};
        } else if (ch >= 0xdc00 && ch <= 0xdfff && (i == 0 || text[i-1] < 0xd800 || text[i-1] > 0xdbff)) return {};
        INPUT key{}; key.type = INPUT_KEYBOARD; key.ki.wScan = ch; key.ki.dwFlags = KEYEVENTF_UNICODE;
        result.push_back(key); key.ki.dwFlags |= KEYEVENTF_KEYUP; result.push_back(key);
    }
    return result;
}
inline bool validRect(Rect r) {
    return std::isfinite(r.x) && std::isfinite(r.y) && std::isfinite(r.width) && std::isfinite(r.height)
        && std::abs(r.x) <= 10000000 && std::abs(r.y) <= 10000000 && r.width >= 1 && r.height >= 1 && r.width <= 10000000 && r.height <= 10000000;
}
inline bool validDisplay(const Display& d) {
    return !d.id.empty() && d.id.size() <= 256 && validRect(d.physical) && std::isfinite(d.encodedWidth) && std::isfinite(d.encodedHeight)
        && d.encodedWidth >= 1 && d.encodedHeight >= 1 && d.encodedWidth <= 10000000 && d.encodedHeight <= 10000000;
}
inline Point clampPoint(Point p, Rect r) {
    return {std::clamp(p.x,r.x,r.x+r.width-1),std::clamp(p.y,r.y,r.y+r.height-1)};
}
inline std::optional<Point> absolutePoint(const Display& d, double x, double y, bool normalized = false) {
    if (!validDisplay(d) || !std::isfinite(x) || !std::isfinite(y)) return {};
    if (normalized && (x < 0 || x > 1 || y < 0 || y > 1)) return {};
    const double nx = normalized ? x : std::clamp(x / d.encodedWidth,0.0,1.0);
    const double ny = normalized ? y : std::clamp(y / d.encodedHeight,0.0,1.0);
    return clampPoint({d.physical.x + nx*d.physical.width,d.physical.y + ny*d.physical.height},d.physical);
}
inline std::optional<INPUT> absoluteInput(Point p, Rect desktop) {
    if (!validRect(desktop) || !std::isfinite(p.x) || !std::isfinite(p.y)) return {};
    p = clampPoint(p,desktop);
    INPUT result{}; result.type = INPUT_MOUSE;
    result.mi.dx = static_cast<LONG>(std::lround((p.x-desktop.x)*65535/std::max(1.0,desktop.width-1)));
    result.mi.dy = static_cast<LONG>(std::lround((p.y-desktop.y)*65535/std::max(1.0,desktop.height-1)));
    result.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    return result;
}
struct Event {
    std::string kind;
    std::uint64_t sequence = 0;
    std::optional<std::uint64_t> epoch;
    std::optional<std::string> generation, button, text, displayId;
    std::optional<double> dx,dy,x,y,mx,my,nx,ny;
    std::optional<bool> down;
    std::optional<unsigned> code;
    unsigned modifiers = 0;
    bool motion() const { return kind == "pointer.move" || kind == "pointer.absolute" || kind == "pointer.scroll"; }
};
struct Parsed { std::string error; std::optional<Event> event; };
inline Parsed parse(std::string_view wire) {
    if (wire.empty() || wire.size() > 65536) return {"input_size",{}};
    try {
        std::map<int,std::set<std::string>> fields;
        const auto callback = [&fields](int depth, nlohmann::json::parse_event_t type, nlohmann::json& value) {
            if (depth > 12) throw std::invalid_argument("input_depth");
            if (type == nlohmann::json::parse_event_t::object_start) fields[depth+1].clear();
            if (type == nlohmann::json::parse_event_t::key && !fields[depth].insert(value.get<std::string>()).second) throw std::invalid_argument("duplicate_field");
            return true;
        };
        const auto j = nlohmann::json::parse(wire.begin(),wire.end(),callback);
        if (!j.is_object()) throw std::invalid_argument("input_object");
        const auto exists = [&j](const char* key) { return j.contains(key) && !j.at(key).is_null(); };
        const auto uintValue = [](const nlohmann::json& v, std::uint64_t maximum) {
            if (!v.is_number_unsigned() && !(v.is_number_integer() && v.get<std::int64_t>() >= 0)) throw std::invalid_argument("input_integer");
            const auto result = v.get<std::uint64_t>();
            if (result > maximum) throw std::invalid_argument("input_integer_range");
            return result;
        };
        Event e; e.kind = j.at("kind").get<std::string>(); e.sequence = uintValue(j.at("sequence"),UINT64_MAX);
        if (exists("inputEpoch")) e.epoch = uintValue(j.at("inputEpoch"),maximumEpoch);
        const auto str = [&j,&exists](const char* key, std::size_t limit) -> std::optional<std::string> {
            if (!exists(key)) return {};
            auto s = j.at(key).get<std::string>(); if (s.size() > limit) throw std::invalid_argument("input_string_size"); return s;
        };
        e.generation = str("generation",64); e.button = str("button",32); e.text = str("text",4096); e.displayId = str("displayId",256);
        const auto num = [&j,&exists](const char* key) -> std::optional<double> {
            if (!exists(key)) return {};
            if (!j.at(key).is_number()) throw std::invalid_argument("input_number");
            const double v = j.at(key).get<double>();
            if (!std::isfinite(v) || std::abs(v) > 1e9) throw std::invalid_argument("input_number_range"); return v;
        };
        e.dx=num("deltaX"); e.dy=num("deltaY"); e.x=num("positionX"); e.y=num("positionY"); e.mx=num("motionX"); e.my=num("motionY"); e.nx=num("normalizedX"); e.ny=num("normalizedY");
        if (exists("isDown")) e.down=j.at("isDown").get<bool>();
        if (exists("keyCode")) e.code=static_cast<unsigned>(uintValue(j.at("keyCode"),65535));
        // Swift encodes the RemoteKeyModifiers OptionSet as its bare raw number; the legacy object form stays accepted.
        const auto& modifiers=j.at("modifiers");
        e.modifiers=static_cast<unsigned>(uintValue(modifiers.is_object() ? modifiers.at("rawValue") : modifiers,65535));
        for (const char* key : {"pressedKeys","pressedButtons"}) {
            const auto& list = j.at(key); const std::size_t limit = std::string_view(key) == "pressedKeys" ? 32 : 8;
            if (!list.is_array() || list.size() > limit) throw std::invalid_argument("input_pressed_size");
            for (const auto& item : list) if (!item.is_string()) throw std::invalid_argument("input_pressed_type");
        }
        if (e.mx.has_value()!=e.my.has_value() || e.nx.has_value()!=e.ny.has_value() || (e.nx && (*e.nx<0 || *e.nx>1 || *e.ny<0 || *e.ny>1))) throw std::invalid_argument("input_coordinates");
        bool valid = false;
        if (e.kind == "pointer.move") valid=e.dx && e.dy && !e.nx;
        else if (e.kind == "pointer.absolute") valid=e.x && e.y && !e.mx;
        else if (e.kind == "pointer.scroll") valid=e.dx && e.dy;
        else if (e.kind == "pointer.button") valid=e.button && e.down && e.x.has_value()==e.y.has_value() && (e.x || !e.nx) && (*e.button=="left" || *e.button=="right" || *e.button=="middle");
        else if (e.kind == "keyboard.key") valid=e.code && e.down;
        else if (e.kind == "keyboard.text") valid=e.text && !e.text->empty();
        else if (e.kind == "input.releasedState") valid=e.generation && !e.generation->empty();
        else return {"unsupported_kind",{}};
        if (!valid) return {"input_fields",{}};
        return {"",e};
    } catch (const std::exception&) { return {"invalid_input",{}}; }
}
}


namespace nexting::input {
struct Identity {
    std::string account, session, generation;
    bool operator==(const Identity& other) const { return account==other.account && session==other.session && generation==other.generation; }
    bool valid() const { return !account.empty() && account.size()<=256 && !session.empty() && session.size()<=256 && !generation.empty() && generation.size()<=64; }
};
struct Gate {
    bool viewApproved=false, inputApproved=false, mediaReady=false, framePresented=false, interactiveDesktop=false;
    // Presentation is a controller-local proof.  It must never be accepted as
    // host input authorization (a signal can arrive before a frame is shown).
    // Keep the field for source compatibility with older fixtures, but ignore it
    // when deciding whether the native host may open its input ledger.
    bool allows() const { return viewApproved && inputApproved && mediaReady && interactiveDesktop; }
};
// Implementations must not throw; sink must outlive Session. Use one serialized owner.
struct Sink {
    virtual ~Sink() = default;
    virtual bool send(const INPUT&) noexcept = 0;
    virtual std::optional<Point> position() noexcept = 0;
};
struct Win32Sink final : Sink {
    bool send(const INPUT& event) noexcept override { INPUT copy=event; return SendInput(1,&copy,sizeof(INPUT))==1; }
    std::optional<Point> position() noexcept override {
        POINT p{}; if (!GetPhysicalCursorPos(&p)) return {}; return Point{static_cast<double>(p.x),static_cast<double>(p.y)};
    }
};
struct Result { bool accepted=false; std::string error; };
class Session {
    const Identity identity_;
    Sink& sink_;
    bool active_=false, stopped_=false;
    std::optional<std::uint64_t> epoch_, reliableSequence_, motionSequence_;
    Display display_{};
    Rect desktop_{};
    std::optional<Point> motionTotals_;
    std::optional<Point> scrollTotals_;
    // Key is native scan/VK/unicode/extended identity, or mouse button identity.
    // Down is recorded BEFORE send; a failed send cannot erase a possible press.
    std::map<std::uint64_t,INPUT> releases_;
    std::map<unsigned,unsigned> pressedKeys_;
    std::set<std::string> pressedButtons_;
    double wheelX_=0,wheelY_=0;
    static std::uint64_t nativeId(const INPUT& i) {
        if (i.type==INPUT_MOUSE) {
            if (i.mi.dwFlags & (MOUSEEVENTF_LEFTDOWN|MOUSEEVENTF_LEFTUP)) return 1ULL<<63;
            if (i.mi.dwFlags & (MOUSEEVENTF_RIGHTDOWN|MOUSEEVENTF_RIGHTUP)) return (1ULL<<63)+1;
            if (i.mi.dwFlags & (MOUSEEVENTF_MIDDLEDOWN|MOUSEEVENTF_MIDDLEUP)) return (1ULL<<63)+2;
            return 0;
        }
        return 1ULL + i.ki.wScan + (static_cast<std::uint64_t>(i.ki.wVk)<<16)
            + (static_cast<std::uint64_t>(i.ki.dwFlags & (KEYEVENTF_UNICODE|KEYEVENTF_EXTENDEDKEY))<<32);
    }
    static bool isDown(const INPUT& i) {
        return i.type==INPUT_KEYBOARD ? !(i.ki.dwFlags & KEYEVENTF_KEYUP) : (i.mi.dwFlags & (MOUSEEVENTF_LEFTDOWN|MOUSEEVENTF_RIGHTDOWN|MOUSEEVENTF_MIDDLEDOWN))!=0;
    }
    static INPUT releaseFor(INPUT i) {
        if (i.type==INPUT_KEYBOARD) i.ki.dwFlags |= KEYEVENTF_KEYUP;
        else {
            if (i.mi.dwFlags & MOUSEEVENTF_LEFTDOWN) i.mi.dwFlags=MOUSEEVENTF_LEFTUP;
            if (i.mi.dwFlags & MOUSEEVENTF_RIGHTDOWN) i.mi.dwFlags=MOUSEEVENTF_RIGHTUP;
            if (i.mi.dwFlags & MOUSEEVENTF_MIDDLEDOWN) i.mi.dwFlags=MOUSEEVENTF_MIDDLEUP;
        }
        return i;
    }
    bool emit(const INPUT& i) {
        const auto id=nativeId(i);
        if (id && isDown(i)) releases_[id]=releaseFor(i);
        if (!sink_.send(i)) return false;
        if (id && !isDown(i)) releases_.erase(id);
        return true;
    }
    static bool modifierInput(const INPUT& i) {
        if (i.type!=INPUT_KEYBOARD) return false;
        for (unsigned code : {54U,55U,56U,58U,59U,60U,61U,62U}) if (nativeId(i)==nativeId(keyInput(*carbonKey(code),true))) return true;
        return false;
    }
    bool releaseHeld() noexcept {
        for (bool modifiers : {false,true}) {
            for (auto it=releases_.begin();it!=releases_.end();) {
                if (modifierInput(it->second)==modifiers && sink_.send(it->second)) it=releases_.erase(it); else ++it;
            }
        }
        pressedKeys_.clear(); pressedButtons_.clear();
        return releases_.empty();
    }
    static bool modifierCode(unsigned code) { return code==54 || code==55 || code==56 || code==58 || code==59 || code==60 || code==61 || code==62; }
    bool synchronizeKeys() {
        unsigned modifiers=0;
        std::vector<INPUT> desired;
        for (const auto& item:pressedKeys_) modifiers |= item.second;
        const std::array<unsigned,4> codes{56,59,58,55};
        for (unsigned n=0;n<4;++n) if (modifiers & (1U<<n)) desired.push_back(keyInput(*carbonKey(codes[n]),true));
        for (const auto& item:pressedKeys_) if (modifierCode(item.first)) desired.push_back(keyInput(*carbonKey(item.first),true));
        for (const auto& item:pressedKeys_) if (!modifierCode(item.first)) desired.push_back(keyInput(*carbonKey(item.first),true));
        std::set<std::uint64_t> wanted;
        for (const auto& i:desired) wanted.insert(nativeId(i));
        std::vector<INPUT> release;
        for (const auto& item:releases_) if (item.second.type==INPUT_KEYBOARD && !wanted.count(item.first)) release.push_back(item.second);
        std::stable_sort(release.begin(),release.end(),[](const INPUT& a,const INPUT& b) { return modifierInput(a)<modifierInput(b); });
        for (const auto& i:release) if (!emit(i)) return false;
        for (const auto& i:desired) if (!releases_.count(nativeId(i)) && !emit(i)) return false;
        return true;
    }
    std::optional<Point> pointer() noexcept {
        auto p=sink_.position(); if (!p || !std::isfinite(p->x) || !std::isfinite(p->y)) return {};
        const auto& r=display_.physical;
        if (p->x<r.x || p->x>=r.x+r.width || p->y<r.y || p->y>=r.y+r.height) return Point{r.x+r.width/2,r.y+r.height/2};
        return p;
    }
    bool move(Point p) { const auto i=absoluteInput(clampPoint(p,display_.physical),desktop_);return i && emit(*i); }
    std::optional<Point> eventPoint(const Event& e) {
        if (e.nx) return absolutePoint(display_,*e.nx,*e.ny,true);
        if (e.x) return absolutePoint(display_,*e.x,*e.y);
        return pointer();
    }
    bool inject(const Event& e) {
        if (e.kind=="keyboard.key") {
            if (*e.down) pressedKeys_.emplace(*e.code,e.modifiers & 15U); else pressedKeys_.erase(*e.code);
            return synchronizeKeys();
        }
        if (e.kind=="keyboard.text") {
            const int bytes=static_cast<int>(e.text->size());
            const int count=MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,e.text->data(),bytes,nullptr,0);
            if (count<=0) return false;
            std::wstring wide(static_cast<std::size_t>(count),L'\0');
            if (MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,e.text->data(),bytes,wide.data(),count)!=count) return false;
            std::u16string utf16; for (wchar_t ch:wide) utf16.push_back(static_cast<char16_t>(ch));
            const auto inputs=unicodeInputs(utf16);if (inputs.empty()) return false;
            for (const auto& i:inputs) if (!emit(i)) return false;
            return true;
        }
        if (e.kind=="pointer.absolute") { const auto p=eventPoint(e); return p && move(*p); }
        if (e.kind=="pointer.move") {
            auto p=pointer();if (!p) return false;
            const Point delta=(motionTotals_ && e.mx) ? Point{*e.mx-motionTotals_->x,*e.my-motionTotals_->y} : Point{*e.dx,*e.dy};
            p->x+=delta.x*display_.physical.width/display_.encodedWidth;
            p->y+=delta.y*display_.physical.height/display_.encodedHeight;
            if (!move(*p)) return false;
            motionTotals_=e.mx ? std::optional<Point>(Point{*e.mx,*e.my}) : std::nullopt;
            return true;
        }
        if (e.kind=="pointer.button") {
            const bool held=pressedButtons_.count(*e.button)!=0;
            if (held==*e.down) return true;
            if (*e.down) { const auto p=eventPoint(e); if (!p || !move(*p)) return false; }
            INPUT i{};i.type=INPUT_MOUSE;
            if (*e.button=="left") i.mi.dwFlags=*e.down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
            else if (*e.button=="right") i.mi.dwFlags=*e.down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
            else i.mi.dwFlags=*e.down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
            if (!*e.down && e.x) {
                // A reliable up carries the final drag endpoint even when the last
                // disposable motion packet was lost. Submit endpoint+up together.
                const auto p=eventPoint(e);if (!p) return false;
                const auto absolute=absoluteInput(*p,desktop_);if (!absolute) return false;
                i.mi.dx=absolute->mi.dx;i.mi.dy=absolute->mi.dy;i.mi.dwFlags|=absolute->mi.dwFlags;
            }
            if (!emit(i)) return false;
            if (*e.down) pressedButtons_.insert(*e.button); else pressedButtons_.erase(*e.button);
            return true;
        }
        if (e.kind=="pointer.scroll") {
            // One Mac on-screen wheel step is 20 points; one Windows notch is 120.
            // Quartz horizontal positive is left; Windows HWHEEL positive is right.
            // Totals make up for a lost disposable packet; a repeated total adds nothing.
            const Point travel=(scrollTotals_ && e.mx) ? Point{*e.mx-scrollTotals_->x,*e.my-scrollTotals_->y} : Point{*e.dx,*e.dy};
            if (e.mx) scrollTotals_=Point{*e.mx,*e.my};
            wheelX_=std::clamp(wheelX_-travel.x*6,-120000.0,120000.0);
            wheelY_=std::clamp(wheelY_+travel.y*6,-120000.0,120000.0);
            for (unsigned axis=0;axis<2;++axis) {
                double& remainder=axis==0 ? wheelX_ : wheelY_;
                const LONG units=static_cast<LONG>(std::trunc(std::clamp(remainder,-120000.0,120000.0)));
                if (!units) continue;
                INPUT i{};i.type=INPUT_MOUSE;i.mi.dwFlags=axis==0 ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL;
                i.mi.mouseData=static_cast<DWORD>(units);if (!emit(i)) return false;remainder-=units;
            }
            return true;
        }
        return releaseHeld();
    }
public:
    Session(Identity identity,Sink& sink):identity_(std::move(identity)),sink_(sink) {}
    Session(const Session&)=delete;
    Session& operator=(const Session&)=delete;
    ~Session() { stop(); }
    bool begin(std::uint64_t epoch,Display display,Rect desktop,Gate gate) {
        invalidate();
        if (stopped_ || !identity_.valid() || !gate.allows() || epoch>maximumEpoch || (epoch_ && epoch<=*epoch_)
            || !validDisplay(display) || !validRect(desktop)) return false;
        const auto& r=display.physical;
        if (r.x<desktop.x || r.y<desktop.y || r.x+r.width>desktop.x+desktop.width || r.y+r.height>desktop.y+desktop.height) return false;
        if (!releases_.empty()) return false;
        epoch_=epoch;display_=std::move(display);desktop_=desktop;active_=true;return true;
    }
    bool releaseHeldInputs() noexcept { return releaseHeld(); }
    bool rebindDisplay(Display display,Rect desktop) noexcept {
        if (!active_ || stopped_ || !validDisplay(display) || !validRect(desktop)) return false;
        const auto& r=display.physical;
        if (r.x<desktop.x || r.y<desktop.y || r.x+r.width>desktop.x+desktop.width || r.y+r.height>desktop.y+desktop.height) return false;
        if (!releaseHeld()) return false;
        motionTotals_.reset();scrollTotals_.reset();wheelX_=0;wheelY_=0;
        display_=std::move(display);desktop_=desktop;return true;
    }
    Result apply(std::string_view wire,const Identity& source) {
        if (!active_ || !(source==identity_)) return {false,"input_scope"};
        const auto parsed=parse(wire);if (!parsed.event) return {false,parsed.error};
        const auto& e=*parsed.event;
        if (!e.epoch || e.epoch!=epoch_ || (e.generation && *e.generation!=identity_.generation)) return {false,"input_scope"};
        if (e.displayId && *e.displayId!=display_.id) return {false,"input_display"};
        if (e.kind=="keyboard.key") {
            if (!carbonKey(*e.code)) return {false,"unsupported_key"};
            // Key-up ignores modifier metadata, as the Mac host does. A held key
            // must still release when Caps Lock/Fn state changes during its hold.
            // Fn on down is metadata for the F-key row, never a Windows key.
            if (*e.down && ((e.modifiers & ~47U)!=0 || ((e.modifiers & 32U) && !(carbonKey(*e.code)->vk>=VK_F1 && carbonKey(*e.code)->vk<=VK_F20)))) return {false,"unsupported_modifiers"};
            if (*e.down && !pressedKeys_.count(*e.code) && pressedKeys_.size()>=32) return {false,"pressed_key_limit"};
        }
        auto& sequence=e.motion() ? motionSequence_ : reliableSequence_;
        if (sequence && e.sequence<=*sequence) return {false,"input_sequence"};
        sequence=e.sequence;
        if (!inject(e)) { invalidate();return {false,"injection_failed"}; }
        return {true,""};
    }
    void invalidate() noexcept {
        active_=false;releaseHeld();reliableSequence_.reset();motionSequence_.reset();motionTotals_.reset();scrollTotals_.reset();wheelX_=0;wheelY_=0;
    }
    void stop() noexcept { stopped_=true;invalidate(); }
    // A regained gate cannot reopen an epoch. Caller must begin a newer one.
    void setGate(Gate gate) noexcept { if (!gate.allows()) invalidate(); }
    std::size_t pendingReleases() const noexcept { return releases_.size(); }
};
}
