// One harness-owned inherited pipe. No listener, executable selection, activation or input injection.
#define NOMINMAX
#include <windows.h>
#include <UIAutomation.h>
#include <wincodec.h>
#include <dwmapi.h>
#include <wrl/client.h>
#include <json.hpp>
#include <atomic>
#include <chrono>
#include <cmath>
#include <filesystem>
#include <iostream>
#include <map>
#include <set>
#include <string>
#include <thread>
#include <vector>

using Json = nlohmann::json;
using Microsoft::WRL::ComPtr;
constexpr size_t kMessageLimit = 2 * 1024 * 1024;
struct Failure { std::string code; };
static void require(bool condition, const char* code) { if (!condition) throw Failure{code}; }
static ULONGLONG now() { return GetTickCount64(); }
static std::string utf8(const std::wstring& value) {
  if (value.empty()) return {};
  int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()), nullptr,0,nullptr,nullptr);
  if (size <= 0) return {};
  std::string result(size,'\0'); WideCharToMultiByte(CP_UTF8,0,value.data(),static_cast<int>(value.size()),result.data(),size,nullptr,nullptr); return result;
}
static std::wstring wide(const std::string& value) {
  int size = MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,value.data(),static_cast<int>(value.size()),nullptr,0);
  require(value.empty() || size > 0,"invalid_text"); std::wstring result(size,L'\0');
  if (size) MultiByteToWideChar(CP_UTF8,0,value.data(),static_cast<int>(value.size()),result.data(),size); return result;
}
static std::string stringProperty(IUIAutomationElement* element, PROPERTYID id) {
  VARIANT value{}; VariantInit(&value);
  if (FAILED(element->GetCurrentPropertyValue(id,&value))) return {};
  std::string result;
  if (value.vt == VT_BSTR && value.bstrVal) {
    // Large provider values are excluded rather than silently accepting a truncated identity.
    if (SysStringLen(value.bstrVal) <= 65536) result = utf8(std::wstring(value.bstrVal,SysStringLen(value.bstrVal)));
  }
  VariantClear(&value); return result;
}
static std::string opaque() {
  GUID id{}; CoCreateGuid(&id); wchar_t value[40]{}; StringFromGUID2(id,value,40); return utf8(value);
}
static std::string windowTitle(HWND window) { wchar_t text[4096]{}; GetWindowTextW(window,text,4096); return utf8(text); }
struct Process {
  DWORD pid = 0; ULONGLONG created = 0; std::wstring path;
  bool operator==(const Process& other) const { return pid == other.pid && created == other.created && path == other.path; }
};
static Process process(DWORD pid) {
  Process result; result.pid = pid;
  HANDLE handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,FALSE,pid);
  if (!handle) return result;
  FILETIME created{}, exited{}, kernel{}, user{}; wchar_t name[32768]{}; DWORD length = 32768;
  if (GetProcessTimes(handle,&created,&exited,&kernel,&user) && QueryFullProcessImageNameW(handle,0,name,&length)) {
    result.created = (static_cast<ULONGLONG>(created.dwHighDateTime)<<32) | created.dwLowDateTime; result.path.assign(name,length);
  }
  CloseHandle(handle); return result;
}
static std::vector<HWND> windows() {
  std::vector<HWND> result;
  EnumWindows([](HWND window,LPARAM raw)->BOOL {
    auto& values = *reinterpret_cast<std::vector<HWND>*>(raw); DWORD cloaked = 0;
    DwmGetWindowAttribute(window,DWMWA_CLOAKED,&cloaked,sizeof(cloaked));
    if (IsWindowVisible(window) && !cloaked && !(GetWindowLongPtrW(window,GWL_EXSTYLE)&WS_EX_TOOLWINDOW) && !windowTitle(window).empty()) values.push_back(window);
    return values.size()<512;
  },reinterpret_cast<LPARAM>(&result)); return result;
}
static DWORD windowPid(HWND window) { DWORD pid=0; GetWindowThreadProcessId(window,&pid); return pid; }
template<class T> static ComPtr<T> pattern(IUIAutomationElement* element,PATTERNID id) {
  ComPtr<T> result; element->GetCurrentPatternAs(id,IID_PPV_ARGS(&result)); return result;
}
static Json range(IUIAutomationElement* element) {
  const auto p=pattern<IUIAutomationRangeValuePattern>(element,UIA_RangeValuePatternId);
  double minimum=0,maximum=0,value=0,step=0;BOOL readOnly=TRUE;
  if(!p||FAILED(p->get_CurrentMinimum(&minimum))||FAILED(p->get_CurrentMaximum(&maximum))||FAILED(p->get_CurrentValue(&value))||FAILED(p->get_CurrentSmallChange(&step))||FAILED(p->get_CurrentIsReadOnly(&readOnly))||readOnly||
    !std::isfinite(minimum)||!std::isfinite(maximum)||!std::isfinite(value)||!std::isfinite(step)||step<=0||maximum<=minimum)return Json::object();
  return {{"min",minimum},{"max",maximum},{"value",value},{"step",step}};
}
static std::string base64(const std::vector<BYTE>& data) {
  constexpr char alphabet[]="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"; std::string out;
  for (size_t i=0;i<data.size();i+=3) {
    unsigned value=static_cast<unsigned>(data[i])<<16;
    if(i+1<data.size()) value|=static_cast<unsigned>(data[i+1])<<8; if(i+2<data.size()) value|=data[i+2];
    out+=alphabet[(value>>18)&63];out+=alphabet[(value>>12)&63];out+=i+1<data.size()?alphabet[(value>>6)&63]:'=';out+=i+2<data.size()?alphabet[value&63]:'=';
  } return out;
}
static Json windowImage(HWND window,int maxEdge) {
  // PrintWindow is target-HWND scoped. A failed/unsupported capture never falls back to screen pixels.
  RECT rect{}; if (!window || IsIconic(window) || !GetWindowRect(window,&rect)) return {{"screenshotUnavailable","window_image_unavailable"}};
  const int width=rect.right-rect.left,height=rect.bottom-rect.top;
  if(width<=0||height<=0||static_cast<int64_t>(width)*height>16000000) return {{"screenshotUnavailable","window_bounds_unavailable"}};
  HDC dc=GetDC(nullptr),memory=CreateCompatibleDC(dc); HBITMAP bitmap=CreateCompatibleBitmap(dc,width,height);
  if(!memory||!bitmap) { if(bitmap)DeleteObject(bitmap);if(memory)DeleteDC(memory);ReleaseDC(nullptr,dc);return {{"screenshotUnavailable","image_encode"}}; }
  HGDIOBJ previous=SelectObject(memory,bitmap); const BOOL captured=PrintWindow(window,memory,2); SelectObject(memory,previous); DeleteDC(memory);ReleaseDC(nullptr,dc);
  Json output={{"screenshotUnavailable","window_image_unavailable"}};
  if(captured) {
    ComPtr<IWICImagingFactory> factory;ComPtr<IWICBitmap> source;ComPtr<IWICBitmapScaler> scaled;ComPtr<IWICFormatConverter> converter;
    ComPtr<IStream> stream;ComPtr<IWICBitmapEncoder> encoder;ComPtr<IWICBitmapFrameEncode> frame;ComPtr<IPropertyBag2> properties;
    const double scale=std::min(1.0,static_cast<double>(maxEdge)/std::max(width,height)); const UINT w=std::max(1,static_cast<int>(width*scale)),h=std::max(1,static_cast<int>(height*scale));
    WICPixelFormatGUID format=GUID_WICPixelFormat24bppBGR;
    if(SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory,nullptr,CLSCTX_INPROC_SERVER,IID_PPV_ARGS(&factory)))&&
      SUCCEEDED(factory->CreateBitmapFromHBITMAP(bitmap,nullptr,WICBitmapIgnoreAlpha,&source))&&
      SUCCEEDED(factory->CreateBitmapScaler(&scaled))&&SUCCEEDED(scaled->Initialize(source.Get(),w,h,WICBitmapInterpolationModeFant))&&
      SUCCEEDED(factory->CreateFormatConverter(&converter))&&SUCCEEDED(converter->Initialize(scaled.Get(),format,WICBitmapDitherTypeNone,nullptr,0,WICBitmapPaletteTypeCustom))&&
      SUCCEEDED(CreateStreamOnHGlobal(nullptr,TRUE,&stream))&&SUCCEEDED(factory->CreateEncoder(GUID_ContainerFormatJpeg,nullptr,&encoder))&&
      SUCCEEDED(encoder->Initialize(stream.Get(),WICBitmapEncoderNoCache))&&SUCCEEDED(encoder->CreateNewFrame(&frame,&properties))&&
      SUCCEEDED(frame->Initialize(properties.Get()))&&SUCCEEDED(frame->SetSize(w,h))&&SUCCEEDED(frame->SetPixelFormat(&format))&&
      SUCCEEDED(frame->WriteSource(converter.Get(),nullptr))&&SUCCEEDED(frame->Commit())&&SUCCEEDED(encoder->Commit())) {
      STATSTG stat{};if(SUCCEEDED(stream->Stat(&stat,STATFLAG_NONAME))&&stat.cbSize.QuadPart>0&&stat.cbSize.QuadPart<1000000) {
        LARGE_INTEGER zero{};stream->Seek(zero,STREAM_SEEK_SET,nullptr);std::vector<BYTE> bytes(static_cast<size_t>(stat.cbSize.QuadPart));ULONG read=0;
        if(SUCCEEDED(stream->Read(bytes.data(),static_cast<ULONG>(bytes.size()),&read))&&read==bytes.size()) output={{"jpegBase64",base64(bytes)},{"width",w},{"height",h},{"imageScope","window"}};
      }
    }
  } DeleteObject(bitmap);return output;
}
struct Target { std::string id,kind,title,documentStamp;Process owner;HWND window=nullptr;ComPtr<IUIAutomationElement> root; };
struct ScopeStamp { ComPtr<IUIAutomationElement> node;std::string stamp; };
struct Element { ComPtr<IUIAutomationElement> value;Json fingerprint,actions;bool settable=false;std::vector<ScopeStamp> scope; };
class Driver {
  ComPtr<IUIAutomation> automation_;ComPtr<IUIAutomationTreeWalker> walker_;
  std::map<std::string,Target> targets_;std::map<std::string,Element> elements_;
  ULONGLONG listed_=0,expires_=0,frameExpires_=0;std::string session_,frame_;Target target_;bool focusChanged_=false;
  bool equal(IUIAutomationElement* a,IUIAutomationElement* b) { BOOL value=FALSE;return a&&b&&SUCCEEDED(automation_->CompareElements(a,b,&value))&&value; }
  bool inside(IUIAutomationElement* element,IUIAutomationElement* root) {
    ComPtr<IUIAutomationElement> cursor=element;
    for(int i=0;cursor&&i<64;i++){if(equal(cursor.Get(),root))return true;ComPtr<IUIAutomationElement> parent;walker_->GetParentElement(cursor.Get(),&parent);cursor=parent;}return false;
  }
  std::string documentStamp(IUIAutomationElement* element) { return stringProperty(element,UIA_NamePropertyId)+"\n"+stringProperty(element,UIA_ValueValuePropertyId); }
  std::vector<ScopeStamp> scope(IUIAutomationElement* element) {
    std::vector<ScopeStamp> result;ComPtr<IUIAutomationElement> cursor=element;
    for(int i=0;cursor&&i<64;i++) {
      CONTROLTYPEID type=0;if(FAILED(cursor->get_CurrentControlType(&type)))return {};
      if(type==UIA_WindowControlTypeId||type==UIA_DocumentControlTypeId)result.push_back({cursor,documentStamp(cursor.Get())});
      if(type==UIA_WindowControlTypeId)return result;
      ComPtr<IUIAutomationElement> parent;walker_->GetParentElement(cursor.Get(),&parent);cursor=parent;
    }return {};
  }
  bool valid(const Target& target) {
    if(!target.owner.created||!(process(target.owner.pid)==target.owner))return false;
    if(!target.window)return true;
    if(!IsWindow(target.window)||windowPid(target.window)!=target.owner.pid)return false;
    ComPtr<IUIAutomationElement> live;if(FAILED(automation_->ElementFromHandle(target.window,&live)))return false;
    if(target.kind=="tab")return inside(target.root.Get(),live.Get())&&documentStamp(target.root.Get())==target.documentStamp;
    return equal(target.root.Get(),live.Get());
  }
  Json metadata(const Target& target) {
    const auto executable=utf8(std::filesystem::path(target.owner.path).filename().wstring());
    return {{"targetId",target.id},{"kind",target.kind},{"app",executable},{"bundleId",executable},{"pid",target.owner.pid},{"title",target.title},{"driver","windows_uia"},{"globalInput",false}};
  }
  bool web(IUIAutomationElement* element) {
    ComPtr<IUIAutomationElement> cursor=element;
    for(int i=0;cursor&&i<64;i++){CONTROLTYPEID type=0;cursor->get_CurrentControlType(&type);if(type==UIA_DocumentControlTypeId)return true;ComPtr<IUIAutomationElement> parent;walker_->GetParentElement(cursor.Get(),&parent);cursor=parent;}return false;
  }
  Json fingerprint(IUIAutomationElement* element) {
    BOOL password=TRUE,enabled=FALSE;CONTROLTYPEID type=0;
    element->get_CurrentIsPassword(&password);element->get_CurrentIsEnabled(&enabled);element->get_CurrentControlType(&type);
    Json stamp={{"role",type},{"title",stringProperty(element,UIA_NamePropertyId)},{"automationId",stringProperty(element,UIA_AutomationIdPropertyId)},
      {"class",stringProperty(element,UIA_ClassNamePropertyId)},{"password",password!=FALSE},{"enabled",enabled!=FALSE}};
    if(!password) {
      stamp["value"]=stringProperty(element,UIA_ValueValuePropertyId);
      if(auto toggle=pattern<IUIAutomationTogglePattern>(element,UIA_TogglePatternId)){ToggleState value;if(SUCCEEDED(toggle->get_CurrentToggleState(&value)))stamp["toggleState"]=static_cast<int>(value);}
      if(auto selected=pattern<IUIAutomationSelectionItemPattern>(element,UIA_SelectionItemPatternId)){BOOL value;if(SUCCEEDED(selected->get_CurrentIsSelected(&value)))stamp["selected"]=value!=FALSE;}
      if(auto expanded=pattern<IUIAutomationExpandCollapsePattern>(element,UIA_ExpandCollapsePatternId)){ExpandCollapseState value;if(SUCCEEDED(expanded->get_CurrentExpandCollapseState(&value)))stamp["expandState"]=static_cast<int>(value);}
      const auto limits=range(element);if(!limits.empty())stamp["range"]=limits;
    }return stamp;
  }
  Json actions(IUIAutomationElement* element,const Json& stamp) {
    Json result=Json::array();if(stamp["password"]==true||stamp["enabled"]!=true)return result;
    if(pattern<IUIAutomationInvokePattern>(element,UIA_InvokePatternId))result.push_back("invoke");
    if(pattern<IUIAutomationTogglePattern>(element,UIA_TogglePatternId))result.push_back("toggle");
    if(pattern<IUIAutomationSelectionItemPattern>(element,UIA_SelectionItemPatternId))result.push_back("select");
    if(pattern<IUIAutomationExpandCollapsePattern>(element,UIA_ExpandCollapsePatternId)){result.push_back("expand");result.push_back("collapse");}
    if(stamp.contains("range")){const auto& limits=stamp["range"];if(limits["value"]<limits["max"])result.push_back("increment");if(limits["value"]>limits["min"])result.push_back("decrement");}
    return result;
  }
  bool settable(IUIAutomationElement* element,const Json& stamp) {
    if(stamp["password"]==true||stamp["enabled"]!=true||web(element))return false;
    const int type=stamp["role"];if(type!=UIA_EditControlTypeId&&type!=UIA_ComboBoxControlTypeId)return false;
    const auto value=pattern<IUIAutomationValuePattern>(element,UIA_ValuePatternId);BOOL readOnly=TRUE;
    return value&&SUCCEEDED(value->get_CurrentIsReadOnly(&readOnly))&&!readOnly;
  }
  void clear() {session_.clear();frame_.clear();elements_.clear();target_=Target{};focusChanged_=false;}
  Json state() {return {{"phase",focusChanged_?"needs_human":"active"},{"epoch",1}};}
public:
  Driver() {
    require(SUCCEEDED(CoCreateInstance(__uuidof(CUIAutomation),nullptr,CLSCTX_INPROC_SERVER,IID_PPV_ARGS(&automation_))),"uia_unavailable");
    require(SUCCEEDED(automation_->get_RawViewWalker(&walker_)),"uia_unavailable");
    ComPtr<IUIAutomation2> bounded;if(SUCCEEDED(automation_.As(&bounded))){bounded->put_ConnectionTimeout(1000);bounded->put_TransactionTimeout(1000);}
  }
  Json handle(const Json& body) {
    require(body.is_object()&&body.value("v",0)==1&&body.contains("id")&&body["id"].is_string(),"bad_request");
    const auto op=body.value("op",std::string());if(!session_.empty()&&now()>=expires_)clear();
    if(op=="app_hello")return {{"ok",true},{"starting",false},{"activeSessionId",session_.empty()?Json(nullptr):Json(session_)}};
    if(op=="app_targets") {
      targets_.clear();const auto filter=body.value("app",std::string());std::set<DWORD> seen;Json out=Json::array();const auto deadline=now()+4000;
      for(HWND window:windows()) {
        if(targets_.size()>=240||now()>deadline)break;const auto owner=process(windowPid(window));if(!owner.created)continue;
        const auto name=utf8(std::filesystem::path(owner.path).filename().wstring());
        if(!filter.empty()&&filter!=name&&filter!=std::to_string(owner.pid))continue;
        if(seen.insert(owner.pid).second){Target app{opaque(),"app",name,"",owner,nullptr,{}};out.push_back(metadata(app));targets_.emplace(app.id,std::move(app));}
        if(filter.empty())continue;
        ComPtr<IUIAutomationElement> root;if(FAILED(automation_->ElementFromHandle(window,&root)))continue;
        Target target{opaque(),"window",windowTitle(window),"",owner,window,root};out.push_back(metadata(target));targets_.emplace(target.id,target);
        if(name=="chrome.exe"||name=="msedge.exe"||name=="firefox.exe"||name=="brave.exe") {
          std::vector<ComPtr<IUIAutomationElement>> pending{root};size_t visited=0;
          while(!pending.empty()&&visited++<250&&now()<deadline&&targets_.size()<256){auto node=pending.back();pending.pop_back();CONTROLTYPEID type=0;BOOL offscreen=TRUE;node->get_CurrentControlType(&type);node->get_CurrentIsOffscreen(&offscreen);
            if(type==UIA_DocumentControlTypeId&&!offscreen){Target tab{opaque(),"tab",stringProperty(node.Get(),UIA_NamePropertyId),documentStamp(node.Get()),owner,window,node};out.push_back(metadata(tab));targets_.emplace(tab.id,std::move(tab));continue;}
            ComPtr<IUIAutomationElement> child;walker_->GetFirstChildElement(node.Get(),&child);for(int n=0;child&&n<100;n++){pending.push_back(child);ComPtr<IUIAutomationElement> next;walker_->GetNextSiblingElement(child.Get(),&next);child=next;}
          }
        }
      }listed_=now();return {{"ok",true},{"targets",out},{"backgroundInput","accessibility_only"}};
    }
    const auto id=body.value("sessionId",std::string());require(!id.empty()&&id.size()<=200,"session_id_required");
    if(op=="app_begin") {
      require(session_.empty(),"session_busy");const auto found=targets_.find(body.value("targetId",std::string()));
      require(found!=targets_.end()&&now()-listed_<=60000,"target_not_listed");require(valid(found->second),"target_changed");
      const int seconds=body.value("maxSeconds",900);require(seconds>=60&&seconds<=3600,"invalid_duration");
      target_=found->second;session_=id;expires_=now()+static_cast<ULONGLONG>(seconds)*1000;
      return {{"ok",true},{"target",metadata(target_)},{"state",state()}};
    }
    require(id==session_,"owner_mismatch");
    if(op=="app_end"){clear();return {{"ok",true},{"state",{{"phase","ended"}}}};}
    if(!valid(target_)){frame_.clear();elements_.clear();throw Failure{"target_changed"};}
    if(op=="app_capture") {
      frame_.clear();elements_.clear();const int maxEdge=body.value("maxEdge",1440);require(maxEdge>=800&&maxEdge<=1600,"invalid_capture");
      const auto query=body.value("query",std::string());require(query.size()<=480,"invalid_query");
      struct Pending {ComPtr<IUIAutomationElement> node;int depth;};std::vector<Pending> pending;
      if(target_.window)pending.push_back({target_.root,0});else for(HWND window:windows())if(windowPid(window)==target_.owner.pid){ComPtr<IUIAutomationElement> node;if(SUCCEEDED(automation_->ElementFromHandle(window,&node)))pending.push_back({node,0});}
      Json rows=Json::array();size_t visited=0;const auto deadline=now()+2000;bool omitted=false;
      while(!pending.empty()&&rows.size()<400&&visited++<2000&&now()<deadline){auto entry=pending.back();pending.pop_back();if(entry.depth>20){omitted=true;continue;}
        auto stamp=fingerprint(entry.node.Get());const bool password=stamp["password"];
        if(!password){ComPtr<IUIAutomationElement> child;walker_->GetFirstChildElement(entry.node.Get(),&child);for(int n=0;child&&n<400;n++){pending.push_back({child,entry.depth+1});ComPtr<IUIAutomationElement> next;walker_->GetNextSiblingElement(child.Get(),&next);child=next;}if(child)omitted=true;}
        const auto available=actions(entry.node.Get(),stamp);const bool editable=settable(entry.node.Get(),stamp);
        if(!query.empty()&&stamp.dump().find(query)==std::string::npos)continue;
        const auto elementId=opaque();Json row=stamp;row["elementId"]=elementId;row["depth"]=entry.depth;row["value"]=password?"[protected]":stamp.value("value",std::string());row["actions"]=available;row["settable"]=editable;
        RECT bounds{};if(SUCCEEDED(entry.node->get_CurrentBoundingRectangle(&bounds)))row["bounds"]={{"x",bounds.left},{"y",bounds.top},{"width",bounds.right-bounds.left},{"height",bounds.bottom-bounds.top}};
        if(!password){if(auto toggle=pattern<IUIAutomationTogglePattern>(entry.node.Get(),UIA_TogglePatternId)){ToggleState value;if(SUCCEEDED(toggle->get_CurrentToggleState(&value)))row["toggleState"]=static_cast<int>(value);}
          if(auto select=pattern<IUIAutomationSelectionItemPattern>(entry.node.Get(),UIA_SelectionItemPatternId)){BOOL selected;if(SUCCEEDED(select->get_CurrentIsSelected(&selected)))row["selected"]=selected!=FALSE;}}
        rows.push_back(row);if(editable||!available.empty()){auto ancestry=scope(entry.node.Get());if(!ancestry.empty())elements_.emplace(elementId,Element{entry.node,stamp,available,editable,std::move(ancestry)});}
      }
      require(valid(target_),"target_changed");frame_=opaque();frameExpires_=now()+30000;
      Json frame={{"frameId",frame_},{"epoch",1},{"elements",rows},{"truncated",omitted||!pending.empty()},{"backgroundInput","accessibility_only"}};
      if(body.value("screenshot",false)){if(target_.kind=="tab")frame["screenshotUnavailable"]="select_a_window";else frame.update(windowImage(target_.window,maxEdge));}
      require(valid(target_),"target_changed");
      return {{"ok",true},{"target",metadata(target_)},{"frame",frame},{"state",state()}};
    }
    require(op=="app_act","bad_request");require(!focusChanged_,"application_changed_focus");
    require(body.contains("actions")&&body["actions"].is_array()&&body["actions"].size()==1,"invalid_action");const auto action=body["actions"][0];
    const auto kind=action.value("kind",std::string());require(kind=="press"||kind=="set_value","background_action_required");
    require(!frame_.empty()&&body.value("frameId",std::string())==frame_&&body.value("epoch",0)==1&&now()<=frameExpires_,"frame_stale");frame_.clear();
    const auto found=elements_.find(action.value("elementId",std::string()));require(found!=elements_.end(),"element_not_observed");auto element=found->second;elements_.clear();
    require(fingerprint(element.value.Get())==element.fingerprint,"element_changed");
    const auto ancestry=scope(element.value.Get());require(ancestry.size()==element.scope.size(),"element_changed");
    for(size_t i=0;i<ancestry.size();i++)require(equal(ancestry[i].node.Get(),element.scope[i].node.Get())&&ancestry[i].stamp==element.scope[i].stamp,"element_changed");
    if(target_.window)require(inside(element.value.Get(),target_.root.Get()),"element_changed");else {ComPtr<IUIAutomationElement> cursor=element.value;bool bound=false;for(int i=0;cursor&&i<64;i++){UIA_HWND window=nullptr;cursor->get_CurrentNativeWindowHandle(&window);if(window&&windowPid(reinterpret_cast<HWND>(window))==target_.owner.pid){bound=true;break;}ComPtr<IUIAutomationElement> parent;walker_->GetParentElement(cursor.Get(),&parent);cursor=parent;}require(bound,"element_changed");}
    require(valid(target_)&&now()<expires_,"target_changed");const auto front=GetForegroundWindow();HRESULT result=E_FAIL;
    if(kind=="set_value") {
      require(element.settable&&settable(element.value.Get(),element.fingerprint)&&action.contains("value")&&action["value"].is_string(),"background_action_unsupported");
      const auto value=action["value"].get<std::string>();require(value.size()<=65536&&value.find('\0')==std::string::npos,"invalid_text");auto native=wide(value);
      auto setter=pattern<IUIAutomationValuePattern>(element.value.Get(),UIA_ValuePatternId);require(!!setter,"element_changed");
      BSTR text=SysAllocStringLen(native.data(),static_cast<UINT>(native.size()));require(text!=nullptr,"invalid_text");result=setter->SetValue(text);SysFreeString(text);
    }else{
      const auto name=action.value("action",std::string());const auto current=actions(element.value.Get(),element.fingerprint);
      require(std::find(element.actions.begin(),element.actions.end(),name)!=element.actions.end()&&std::find(current.begin(),current.end(),name)!=current.end(),"background_action_unsupported");
      if(name=="invoke"){auto p=pattern<IUIAutomationInvokePattern>(element.value.Get(),UIA_InvokePatternId);require(!!p,"element_changed");result=p->Invoke();}
      else if(name=="toggle"){auto p=pattern<IUIAutomationTogglePattern>(element.value.Get(),UIA_TogglePatternId);require(!!p,"element_changed");result=p->Toggle();}
      else if(name=="select"){auto p=pattern<IUIAutomationSelectionItemPattern>(element.value.Get(),UIA_SelectionItemPatternId);require(!!p,"element_changed");result=p->Select();}
      else if(name=="expand"||name=="collapse"){auto p=pattern<IUIAutomationExpandCollapsePattern>(element.value.Get(),UIA_ExpandCollapsePatternId);require(!!p,"element_changed");result=name=="expand"?p->Expand():p->Collapse();}
      else if(name=="increment"||name=="decrement"){
        require(!action.contains("steps")||action["steps"]==1,"background_action_unsupported");
        const auto limits=range(element.value.Get());require(!limits.empty()&&limits==element.fingerprint["range"],"element_changed");
        auto p=pattern<IUIAutomationRangeValuePattern>(element.value.Get(),UIA_RangeValuePatternId);require(!!p,"element_changed");
        const double next=limits["value"].get<double>()+(name=="increment"?1:-1)*limits["step"].get<double>();
        result=p->SetValue(std::clamp(next,limits["min"].get<double>(),limits["max"].get<double>()));
      }
    }
    focusChanged_=front!=GetForegroundWindow();require(SUCCEEDED(result),"result_unknown");
    return {{"ok",true},{"applied",1},{"delivery","accessibility"},{"focusChanged",focusChanged_},{"verificationRequired",true},{"state",state()}};
  }
};
int main() {
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  if(FAILED(CoInitializeEx(nullptr,COINIT_MULTITHREADED)))return 2;
  std::atomic<ULONGLONG> deadline{0};std::atomic<bool> done{false};
  std::thread watchdog([&]{while(!done){const auto until=deadline.load();if(until&&now()>until)ExitProcess(3);Sleep(50);}});
  try {
    Driver driver;std::string line;char byte;
    while(std::cin.get(byte)) {
      if(byte!='\n'){if(line.size()>=kMessageLimit)break;line+=byte;continue;}
      deadline=now()+10000;Json reply,id=nullptr;
      try{const auto body=Json::parse(line);if(body.is_object()&&body.contains("id"))id=body["id"];reply=driver.handle(body);}
      catch(const Failure& error){reply={{"ok",false},{"error",error.code}};}
      catch(...){reply={{"ok",false},{"error","bad_request"}};}
      reply["v"]=1;reply["id"]=id;auto wire=reply.dump();if(wire.size()>kMessageLimit)wire=Json({{"v",1},{"id",id},{"ok",false},{"error","response_too_large"}}).dump();
      std::cout<<wire<<std::endl;deadline=0;line.clear();if(!std::cout)break;
    }
  }catch(...){}
  done=true;watchdog.join();CoUninitialize();return 0;
}
