#pragma once
#include <cstdint>
#include <string>
#include <string_view>
#include <set>
#include <regex>
#include <vector>
#include <stdexcept>
#include <utility>
#include <mutex>
#include <map>
#include "json.hpp"
#include "terminal_schema.hpp"
namespace nexting::terminal {
using Json=nlohmann::json;
inline constexpr const char* kControl="terminal-control-v1";
inline constexpr const char* kOutput="terminal-output-v1";
inline void Check(bool value){if(!value)throw std::runtime_error("terminal_protocol");}
inline Json Parse(std::string_view text){
 std::vector<std::set<std::string>> keys;
 return Json::parse(text,[&](int depth,Json::parse_event_t event,Json& value){Check(depth<=16);if(event==Json::parse_event_t::object_start)keys.emplace_back();else if(event==Json::parse_event_t::key){Check(!keys.empty()&&keys.back().insert(value.get<std::string>()).second);}else if(event==Json::parse_event_t::object_end)keys.pop_back();return true;});
}
inline size_t Codepoints(std::string_view text,bool rejectControls=false){
 size_t count=0;for(size_t i=0;i<text.size();){auto a=static_cast<unsigned char>(text[i++]);uint32_t cp=a;unsigned more=0;uint32_t minimum=0;
 if(a>=0xc2&&a<=0xdf){more=1;cp=a&31;minimum=0x80;}else if(a>=0xe0&&a<=0xef){more=2;cp=a&15;minimum=0x800;}else if(a>=0xf0&&a<=0xf4){more=3;cp=a&7;minimum=0x10000;}else Check(a<0x80);
 for(unsigned j=0;j<more;j++){Check(i<text.size());auto b=static_cast<unsigned char>(text[i++]);Check((b&0xc0)==0x80);cp=(cp<<6)|(b&63);}Check(cp>=minimum&&cp<=0x10ffff&&!(cp>=0xd800&&cp<=0xdfff));if(rejectControls)Check(cp>31&&!(cp>=127&&cp<=159));++count;
 }return count;
}
inline bool Type(const Json& value,const std::string& type){return type=="null"?value.is_null():type=="string"?value.is_string():type=="integer"?value.is_number_integer():type=="object"?value.is_object():type=="array"?value.is_array():type=="boolean"?value.is_boolean():false;}
inline bool Matches(const Json& value,const Json& schema){
 if(schema.contains("const")&&value!=schema["const"])return false;
 if(schema.contains("enum")){bool found=false;for(const auto& item:schema["enum"])if(item==value)found=true;if(!found)return false;}
 if(schema.contains("type")){auto types=schema["type"];if(types.is_string())types=Json::array({types});bool found=false;for(const auto& type:types)if(Type(value,type.get<std::string>()))found=true;if(!found)return false;}
 if(value.is_string()){
  const auto text=value.get<std::string>();const auto count=Codepoints(text);
  if((schema.contains("minLength")&&count<schema["minLength"].get<size_t>())||(schema.contains("maxLength")&&count>schema["maxLength"].get<size_t>()))return false;
  if(schema.contains("pattern")){const auto pattern=schema["pattern"].get<std::string>();
   if(pattern=="^[^\\u0000-\\u001f\\u007f-\\u009f]+$"){if(!count)return false;Codepoints(text,true);}
   else if(pattern=="^[\\u0021-\\u007e]+$"){if(text.empty())return false;for(unsigned char c:text)if(c<33||c>126)return false;}
   else {static std::mutex cacheMutex;static std::map<std::string,std::regex> patterns;std::lock_guard<std::mutex> lock(cacheMutex);auto it=patterns.find(pattern);if(it==patterns.end())it=patterns.emplace(pattern,std::regex(pattern)).first;if(!std::regex_match(text,it->second))return false;}
  }
 }
 if(value.is_number()){if(schema.contains("minimum")&&value.get<double>()<schema["minimum"].get<double>())return false;if(schema.contains("maximum")&&value.get<double>()>schema["maximum"].get<double>())return false;}
 if(value.is_array()){if(schema.contains("maxItems")&&value.size()>schema["maxItems"].get<size_t>())return false;if(schema.contains("items"))for(const auto& item:value)if(!Matches(item,schema["items"]))return false;}
 if(schema.contains("properties")){if(!value.is_object())return false;for(const auto& key:schema["required"])if(!value.contains(key.get<std::string>()))return false;const auto& props=schema["properties"];for(auto it=value.begin();it!=value.end();++it)if(!props.contains(it.key())||!Matches(it.value(),props[it.key()]))return false;}
 return true;
}
inline const Json& Schemas(){static const auto schema=Json::parse(kHeaderSchema);return schema;}
inline void Validate(const Json& header){
 Check(header.is_object()&&header.contains("type")&&header["type"].is_string());const auto type=header["type"].get<std::string>();bool matched=false;
 if(type=="terminalAdmission"){static const auto admission=Json::parse(kAdmissionSchema);matched=Matches(header,admission);}else for(const auto& schema:Schemas()["oneOf"])if(schema["properties"]["type"]["const"]==type){matched=Matches(header,schema);break;}
 Check(matched);if(type=="authRequest"||type=="authChallenge"){const bool takeover=header["purpose"]=="takeover";Check(takeover?(header.contains("ptyId")&&header.contains("expectedAttachEpoch")):(!header.contains("ptyId")&&!header.contains("expectedAttachEpoch")));}
 Check(type!="authSubmit");
}
inline bool OutputType(std::string_view type){return type=="snapshotBegin"||type=="snapshotChunk"||type=="snapshotEnd"||type=="output";}
inline bool ControllerType(std::string_view type){static const std::set<std::string_view> values={"hello","list","create","attach","takeover","input","resize","snapshotApplied","outputAck","detach","rename","terminate","status","authRequest","nativeAuthSubmit","authCancel","terminalAdmission"};return values.count(type)>0;}
inline uint32_t U32(const char* p){auto b=reinterpret_cast<const unsigned char*>(p);return(uint32_t(b[0])<<24)|(uint32_t(b[1])<<16)|(uint32_t(b[2])<<8)|b[3];}
inline void Put32(std::string& s,uint32_t n){s.push_back(static_cast<char>(n>>24));s.push_back(static_cast<char>(n>>16));s.push_back(static_cast<char>(n>>8));s.push_back(static_cast<char>(n));}
inline void Wipe(std::string& value){volatile char* p=value.empty()?nullptr:&value[0];for(size_t i=0;i<value.size();i++)p[i]=0;}
struct WipeOnExit {std::string& value;~WipeOnExit(){Wipe(value);}};
struct Frame {
 Json header;std::string payload;
 Frame(Json h,std::string p):header(std::move(h)),payload(std::move(p)){}
 Frame(const Frame&)=delete;Frame& operator=(const Frame&)=delete;
 Frame(Frame&& other)noexcept:header(std::move(other.header)),payload(std::move(other.payload)){}
 ~Frame(){Wipe(payload);}
};
inline Frame Decode(std::string_view bytes,std::string_view channel){
 Check(channel==kControl||channel==kOutput);Check(bytes.size()>=8&&bytes.size()<=(channel==kControl?8192:16384)&&U32(bytes.data())==bytes.size()-4);
 auto size=U32(bytes.data()+4);Check(size>=2&&size<=8192&&size<=bytes.size()-8);auto header=Parse(bytes.substr(8,size));Validate(header);const auto type=header["type"].get<std::string>();Check(OutputType(type)==(channel==kOutput));auto payload=bytes.substr(8+size);
 if(type=="input"||type=="nativeAuthSubmit")Check(!payload.empty()&&payload.size()<=4096);else if(type=="output"||type=="snapshotChunk")Check(!payload.empty());else Check(payload.empty());
 return{std::move(header),std::string(payload)};
}
inline std::string Encode(const Json& header,std::string_view payload={}){auto text=header.dump();std::string frame;Put32(frame,static_cast<uint32_t>(4+text.size()+payload.size()));Put32(frame,static_cast<uint32_t>(text.size()));frame+=text;frame+=payload;Decode(frame,OutputType(header["type"].get<std::string>())?kOutput:kControl);return frame;}
inline void Context(const Json& header,const Json& trusted){for(const auto* field:{"hostId","transportId","managerEpoch","policyVersion","stopGeneration"})Check(header.contains(field)&&trusted.contains(field)&&header[field]==trusted[field]);}
inline std::string Hex(std::string_view bytes){static const char* digits="0123456789abcdef";std::string out;out.reserve(bytes.size()*2);for(unsigned char b:bytes){out+=digits[b>>4];out+=digits[b&15];}return out;}
inline std::string Unhex(std::string_view text){Check(text.size()%2==0&&text.size()<=32768);std::string out;out.reserve(text.size()/2);auto digit=[](char c){if(c>='0'&&c<='9')return c-'0';if(c>='a'&&c<='f')return c-'a'+10;throw std::runtime_error("terminal_hex");};for(size_t i=0;i<text.size();i+=2)out+=static_cast<char>((digit(text[i])<<4)|digit(text[i+1]));return out;}
}
