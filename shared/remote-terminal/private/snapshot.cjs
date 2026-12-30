/* P0 only. Explicit xterm 6.0.0 state adapter; private API, not a public API guarantee.
 * Call only with an idle parsing queue. Restore into a NEW terminal before open().
 * No addons/custom parser handlers; state is content and stays in memory.
 */
(function(root) {
'use strict';
const FORMAT='nexting-xterm6-explicit-p0/1';
const prepared=new WeakMap();
function handlers(c){const p=c._inputHandler._parser;return [p._csiHandlers,p._escHandlers,p._executeHandlers,p._oscParser._handlers,p._dcsParser._handlers].map(table=>Object.keys(table).sort().flatMap(k=>[k,...(Array.isArray(table[k])?table[k]:[table[k]])]));}
function handlerShape(c){const p=c._inputHandler._parser;return [p._csiHandlers,p._escHandlers,p._executeHandlers,p._oscParser._handlers,p._dcsParser._handlers].map(table=>Object.keys(table).sort().map(k=>[k,Array.isArray(table[k])?table[k].length:1]));}
function sameHandlers(a,b){return a.every((v,i)=>v.length===b[i].length&&v.every((x,j)=>x===b[i][j]));}
function defaultPalette(){
 // xterm 6.0.0 default Tango + 6x6x6 cube + greys (browser/Types.ts, MIT).
 const p=['2e3436','cc0000','4e9a06','c4a000','3465a4','75507b','06989a','d3d7cf','555753','ef2929','8ae234','fce94f','729fcf','ad7fa8','34e2e2','eeeeec'].map(h=>[0,2,4].map(i=>parseInt(h.slice(i,i+2),16)));
 const v=[0,95,135,175,215,255];for(let i=0;i<216;i++)p.push([v[Math.floor(i/36)%6],v[Math.floor(i/6)%6],v[i%6]]);
 for(let i=0;i<24;i++)p.push([8+i*10,8+i*10,8+i*10]);p.push([255,255,255],[0,0,0],[255,255,255]);return p;
}
function prepare(t,version,{role='host',palette=defaultPalette()}={}){
 const c=inspect(t,version);ensure(!prepared.has(t),'already_prepared');validatePalette(palette);
 // Parser diagnostics can include terminal parameters; this content runtime never logs them.
 t.options.logLevel='off';
 // Public handler registration before prepare must not evade the later identity guard.
 const baseline=new t.constructor({allowProposedApi:true});
 try{ensure(JSON.stringify(handlerShape(c))===JSON.stringify(handlerShape(baseline._core)),'custom_parser_handlers_not_supported');}finally{baseline.dispose();}
 ensure(['host','viewer'].includes(role),'invalid_role');
 const state={base:copy(palette),colors:copy(palette),viewer:role==='viewer',writes:0,restored:false,historyDropped:0,handlers:handlers(c),provider:c.unicodeService._activeProvider};prepared.set(t,state);
 const write=t.write;t.write=function(...args){state.writes++;return write.apply(this,args);};
 // Count real normal-history evictions once, including ordinary scrollback rollover.
 // Full reset replaces the normal buffer/list, so rebind on activation as well.
 let historyList,historySubscription;
 const bindHistory=()=>{const list=c._bufferService.buffers.normal.lines;if(list===historyList)return;historySubscription?.dispose();historyList=list;historySubscription=list.onTrim(amount=>{state.historyDropped+=amount;});};
 bindHistory();c._register(c._bufferService.buffers.onBufferActivate(bindHistory));
 c._register({dispose:()=>historySubscription?.dispose()});
 c._inputHandler.onColor(events=>{
  for(const e of events){
   if(e.type===1)state.colors[e.index]=[...e.color];
   else if(e.type===2){if(e.index===undefined)for(let i=0;i<256;i++)state.colors[i]=[...state.base[i]];else state.colors[e.index]=[...state.base[e.index]];}
   else if(e.type===0&&!state.viewer){
    const ident=e.index<256?'4;'+e.index:String(e.index-246);
    const rgb=state.colors[e.index].map(x=>(x*257).toString(16).padStart(4,'0')).join('/');
    c.coreService.triggerDataEvent('\x1b]'+ident+';rgb:'+rgb+'\x1b\\');
   }
  }
 });
 if(state.viewer)suppressViewerReplies(t);
 return t;
}
function validatePalette(p){ensure(Array.isArray(p)&&p.length===259&&p.every(c=>Array.isArray(c)&&c.length===3&&c.every(n=>Number.isInteger(n)&&n>=0&&n<=255)),'invalid_palette');}
function syncPalette(t){
 const state=prepared.get(t),theme=t._core._themeService;ensure(state&&theme,'browser_open_required');
 const color=rgb=>({css:'#'+rgb.map(x=>x.toString(16).padStart(2,'0')).join(''),rgba:((rgb[0]<<24)|(rgb[1]<<16)|(rgb[2]<<8)|255)>>>0});
 const base=state.base.map(color),current=state.colors.map(color);
 theme._restoreColors={ansi:base.slice(0,256),foreground:base[256],background:base[257],cursor:base[258]};
 theme.modifyColors(c=>{c.ansi=current.slice(0,256);c.foreground=current[256];c.background=current[257];c.cursor=current[258];});
}
function links(c){const service=c._oscLinkService,bs=c._bufferService.buffers;return {nextId:service._nextId,entries:Array.from(service._dataByLinkId.values(),e=>({id:e.id,data:copy(e.data),lines:e.lines.map(m=>{const b=bs.normal.markers.includes(m)?'normal':bs.alt.markers.includes(m)?'alt':null;ensure(b!==null,'unowned_link_marker');return [b,m.line];})}))};}
function restoreLinks(c,s){const service=c._oscLinkService,bs=c._bufferService.buffers;service._dataByLinkId.clear();service._entriesWithId.clear();service._nextId=s.nextId;
 for(const e of s.entries){const entry={id:e.id,data:copy(e.data),lines:[]};if(entry.data.id!==undefined){entry.key=entry.data.id+';;'+entry.data.uri;service._entriesWithId.set(entry.key,entry);}service._dataByLinkId.set(entry.id,entry);
  for(const [name,line]of e.lines){const marker=bs[name].addMarker(line);entry.lines.push(marker);marker.onDispose(()=>service._removeMarkerFromLink(entry,marker));}
 }
}
const fields=['x','y','ybase','ydisp','scrollTop','scrollBottom','savedX','savedY'];
const optionKeys=['scrollback','tabStopWidth','convertEol','windowsMode','windowsPty','reflowCursorLine','termName','cursorStyle','cursorBlink','cursorWidth','windowOptions'];
const copy=x=>x===undefined?null:JSON.parse(JSON.stringify(x));
const ensure=(b,s)=>{if(!b)throw Error(s);};
function inspect(t,version) {
 ensure(version==='6.0.0','engine_version_mismatch');
 const c=t._core,h=c?._inputHandler,b=c?._bufferService;
 ensure(h&&b&&c._charsetService&&c.coreService&&c.unicodeService,'engine_shape_mismatch');
 ensure(h._parser.currentState===0&&!h._parseStack.paused,'parser_not_at_boundary');
 ensure(h._utf8Decoder.interim.every(n=>n===0)&&h._stringDecoder._interim===0,'incomplete_character');
 ensure(c._writeBuffer._pendingData===0,'pending_write');
 ensure(c.unicodeService.activeVersion==='6','unsupported_unicode_provider');
 if(prepared.has(t)){const state=prepared.get(t);ensure(sameHandlers(state.handlers,handlers(c)),'custom_parser_handlers_not_supported');ensure(state.provider===c.unicodeService._activeProvider,'custom_unicode_provider_not_supported');}
 ensure(b.buffers.normal.getBlankLine(h._curAttrData)._data instanceof Uint32Array,'engine_cell_shape_mismatch');
 return c;
}
function attr(a){return [a.fg,a.bg,a.extended._ext,a.extended.urlId];}
function putAttr(target,a){target.fg=a[0];target.bg=a[1];target.extended=target.extended.clone();target.extended.ext=a[2];target.extended.urlId=a[3];}
function buffer(b){
 const r={};for(const k of fields)r[k]=b[k];
 r.tabs=copy(b.tabs);r.savedCharset=copy(b.savedCharset);r.savedAttr=attr(b.savedCurAttrData);
 r.lines=Array.from({length:b.lines.length},(_,i)=>{const l=b.lines.get(i),extended={};
  for(const [k,v] of Object.entries(l._extendedAttrs)){if(v){extended[k]=[v._ext,v.urlId];}}
  return {length:l.length,data:Array.from(l._data.subarray(0,l.length*3)),combined:copy(l._combined),extended,wrapped:l.isWrapped};
 });return r;
}
function capture(t,version,{maxBytes=8*1024*1024}={}){
 const c=inspect(t,version),h=c._inputHandler,bs=c._bufferService,cs=c.coreService;
 ensure(prepared.has(t),'prepare_before_first_write_required');

 const options={};for(const k of optionKeys)options[k]=copy(c.optionsService.rawOptions[k]);
 const s={format:FORMAT,engine:version,historyDropped:prepared.get(t).historyDropped,cols:t.cols,rows:t.rows,options,palette:{base:copy(prepared.get(t).base),colors:copy(prepared.get(t).colors)},links:links(c),
  active:bs.buffers.active===bs.buffers.normal?'normal':'alt',normal:buffer(bs.buffers.normal),alt:buffer(bs.buffers.alt),
  attr:attr(h._curAttrData),eraseAttr:attr(h._eraseAttrDataInternal),
  modes:copy(cs.modes),decModes:copy(cs.decPrivateModes),cursorInitialized:cs.isCursorInitialized,cursorHidden:cs.isCursorHidden,
  charset:{active:copy(c._charsetService.charset),glevel:c._charsetService.glevel,sets:copy(c._charsetService._charsets)},
  precedingJoinState:h._parser.precedingJoinState,
  title:h._windowTitle,icon:h._iconName,titleStack:copy(h._windowTitleStack),iconStack:copy(h._iconNameStack),
  mouse:{protocol:c.coreMouseService.activeProtocol,encoding:c.coreMouseService.activeEncoding}};
 ensure(Number.isInteger(maxBytes)&&maxBytes>0&&maxBytes<=8*1024*1024,'invalid_snapshot_budget');
 const size=()=>new TextEncoder().encode(JSON.stringify(s)).length;
 while(size()>maxBytes&&s.normal.ybase>0){
  const n=Math.max(1,Math.ceil(s.normal.ybase/4));s.normal.lines.splice(0,n);s.normal.ybase-=n;s.normal.ydisp=Math.max(0,s.normal.ydisp-n);s.normal.savedY=Math.max(0,s.normal.savedY-n);s.historyDropped+=n;
  for(const e of s.links.entries)e.lines=e.lines.filter(m=>m[0]!=='normal'||m[1]>=n).map(m=>m[0]==='normal'?['normal',m[1]-n]:m);
  s.links.entries=s.links.entries.filter(e=>e.lines.length);
 }
 ensure(size()<=maxBytes,'current_screen_exceeds_snapshot_budget');validate(s);
 // Budget eviction is a real host-history eviction, not a divergent viewer-only copy.
 // Commit only after the complete candidate passes validation and the budget check.
 // The manager must serialize capture with output/resize, as for all adapter operations.
 const dropped=s.historyDropped-prepared.get(t).historyDropped;
 if(dropped){
  const normal=bs.buffers.normal;
  normal.lines.trimStart(dropped);
  normal.ybase=s.normal.ybase;normal.ydisp=s.normal.ydisp;normal.savedY=s.normal.savedY;
  prepared.get(t).historyDropped=s.historyDropped;
 }
 return s;
}
function validate(s){
 const exact=(o,keys)=>{ensure(o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).sort().join(',')===[...keys].sort().join(','),'invalid_object_fields');};
 const integer=(n,lo,hi)=>ensure(Number.isInteger(n)&&n>=lo&&n<=hi,'invalid_integer');
 const bool=n=>ensure(typeof n==='boolean','invalid_boolean');
 const str=(n,max)=>ensure(typeof n==='string'&&n.length<=max,'invalid_string');
 const attributes=a=>{ensure(Array.isArray(a)&&a.length===4,'invalid_attributes');a.slice(0,3).forEach(n=>integer(n,-2147483648,4294967295));integer(a[3],0,Number.MAX_SAFE_INTEGER);};
 const charset=o=>{if(o===null)return;ensure(o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length<=128,'invalid_charset');for(const [k,v] of Object.entries(o)){ensure(k.length===1,'invalid_charset_key');str(v,16);}};
 const clean=(o,depth=0)=>{ensure(depth<20,'snapshot_too_deep');if(o&&typeof o==='object')for(const [k,v] of Object.entries(o)){ensure(!['__proto__','prototype','constructor'].includes(k),'unsafe_key');clean(v,depth+1);}};
 clean(s);ensure(new TextEncoder().encode(JSON.stringify(s)).length<=8*1024*1024,'snapshot_too_large');
 exact(s,['format','engine','historyDropped','cols','rows','options','palette','links','active','normal','alt','attr','eraseAttr','modes','decModes','cursorInitialized','cursorHidden','charset','precedingJoinState','title','icon','titleStack','iconStack','mouse']);
 ensure(s.format===FORMAT&&s.engine==='6.0.0','snapshot_version_mismatch');integer(s.cols,2,400);integer(s.rows,1,200);integer(s.historyDropped,0,Number.MAX_SAFE_INTEGER);
 exact(s.palette,['base','colors']);validatePalette(s.palette.base);validatePalette(s.palette.colors);
 exact(s.links,['nextId','entries']);integer(s.links.nextId,1,Number.MAX_SAFE_INTEGER);ensure(Array.isArray(s.links.entries)&&s.links.entries.length<=10000,'invalid_links');const ids=new Set(),keys=new Set();
 for(const e of s.links.entries){exact(e,['id','data','lines']);integer(e.id,1,s.links.nextId-1);ensure(!ids.has(e.id),'duplicate_link');ids.add(e.id);ensure(e.data&&Object.keys(e.data).every(k=>['id','uri'].includes(k)),'invalid_link_data');str(e.data.uri,65536);if(e.data.id!==undefined){str(e.data.id,65536);const key=e.data.id+';;'+e.data.uri;ensure(!keys.has(key),'duplicate_link_key');keys.add(key);}
 ensure(Array.isArray(e.lines)&&e.lines.length>0&&e.lines.length<=10000,'invalid_link_markers');for(const m of e.lines){ensure(Array.isArray(m)&&m.length===2&&['normal','alt'].includes(m[0]),'invalid_link_marker');integer(m[1],0,10000+s.rows);}
 }
 exact(s.options,optionKeys);integer(s.options.scrollback,0,10000);integer(s.options.tabStopWidth,1,400);
 for(const k of ['convertEol','windowsMode','reflowCursorLine','cursorBlink'])bool(s.options[k]);
 integer(s.options.cursorWidth,1,100);ensure(['block','underline','bar'].includes(s.options.cursorStyle),'invalid_cursor_style');str(s.options.termName,64);
 ensure(s.options.windowsPty&&typeof s.options.windowsPty==='object'&&!Array.isArray(s.options.windowsPty)&&Object.keys(s.options.windowsPty).every(k=>['backend','buildNumber'].includes(k)),'invalid_windows_pty');
 if(s.options.windowsPty.backend!==undefined)ensure(['conpty','winpty'].includes(s.options.windowsPty.backend),'invalid_windows_backend');
 if(s.options.windowsPty.buildNumber!==undefined)integer(s.options.windowsPty.buildNumber,1,1000000);
 // Only default disabled window-manipulation capability is supported in this isolated adapter.
 exact(s.options.windowOptions,[]);
 ensure(s.active==='normal'||s.active==='alt','invalid_buffer');
 for(const [name,b] of [['normal',s.normal],['alt',s.alt]]){
  exact(b,[...fields,'tabs','savedCharset','savedAttr','lines']);
  ensure(Array.isArray(b.lines)&&b.lines.length<=s.rows+(name==='normal'?s.options.scrollback:0),'invalid_lines');
  if(name==='normal'||s.active===name)ensure(b.lines.length>=s.rows,'missing_viewport');
  for(const k of fields)integer(b[k],0,10000+s.rows);
  ensure(b.x<=s.cols&&b.y<s.rows&&b.scrollTop<=b.scrollBottom&&b.scrollBottom<s.rows&&b.ydisp<=b.ybase,'invalid_buffer_range');
  ensure(b.ybase<=Math.max(0,b.lines.length-s.rows),'invalid_base');
  integer(b.savedX,0,400);integer(b.savedY,0,10000+s.rows);
  ensure(b.tabs&&typeof b.tabs==='object'&&!Array.isArray(b.tabs),'invalid_tabs');
  for(const [k,v] of Object.entries(b.tabs)){ensure(/^\d+$/.test(k)&&+k<400,'invalid_tab_key');bool(v);}
  charset(b.savedCharset);attributes(b.savedAttr);
  for(const l of b.lines){
   exact(l,['length','data','combined','extended','wrapped']);integer(l.length,s.cols,400);bool(l.wrapped);
   ensure(Array.isArray(l.data)&&l.data.length===l.length*3,'invalid_cell_data');l.data.forEach(x=>integer(x,0,4294967295));
   for(const key of ['combined','extended'])ensure(l[key]&&typeof l[key]==='object'&&!Array.isArray(l[key]),'invalid_cell_map');
   for(const [k,v] of Object.entries(l.combined)){ensure(/^\d+$/.test(k)&&+k<400,'invalid_combined_key');str(v,65536);}
   for(const [k,v] of Object.entries(l.extended)){ensure(/^\d+$/.test(k)&&+k<400,'invalid_extended_key');ensure(Array.isArray(v)&&v.length===2,'invalid_extended');integer(v[0],-2147483648,4294967295);integer(v[1],0,Number.MAX_SAFE_INTEGER);}
   // Combined content bits require a corresponding string. No invalid codepoint or width reaches xterm.
   for(let i=0;i<l.length;i++){const v=l.data[i*3];ensure((v>>>22)<=2,'invalid_cell_width');if(l.data[i*3+2]&0x10000000)ensure(l.extended[i]!==undefined,'missing_extended');if(v&0x200000)ensure(typeof l.combined[i]==='string'&&l.combined[i].length>0,'missing_combined');else {const cp=v&0x1fffff;ensure(cp<=0x10ffff&&(cp<0xd800||cp>0xdfff),'invalid_codepoint');}}
  }
 }
 for(const e of s.links.entries)for(const m of e.lines)ensure(m[1]<s[m[0]].lines.length,'link_marker_out_of_buffer');
 attributes(s.attr);attributes(s.eraseAttr);exact(s.modes,['insertMode']);bool(s.modes.insertMode);
 const decKeys=['applicationCursorKeys','applicationKeypad','bracketedPasteMode','origin','reverseWraparound','sendFocus','synchronizedOutput','wraparound'];
 ensure(s.decModes&&Object.keys(s.decModes).every(k=>[...decKeys,'cursorBlink','cursorStyle'].includes(k)),'invalid_dec_modes');for(const k of decKeys)bool(s.decModes[k]);
 if(s.decModes.cursorBlink!==undefined)bool(s.decModes.cursorBlink);
 if(s.decModes.cursorStyle!==undefined)ensure(['block','underline','bar'].includes(s.decModes.cursorStyle),'invalid_dec_cursor');
 bool(s.cursorInitialized);bool(s.cursorHidden);exact(s.charset,['active','glevel','sets']);charset(s.charset.active);integer(s.charset.glevel,0,3);
 ensure(Array.isArray(s.charset.sets)&&s.charset.sets.length<=4,'invalid_charsets');s.charset.sets.forEach(charset);
 integer(s.precedingJoinState,0,4294967295);str(s.title,65536);str(s.icon,65536);
 for(const a of [s.titleStack,s.iconStack]){ensure(Array.isArray(a)&&a.length<=10,'invalid_title_stack');a.forEach(x=>str(x,65536));}
 exact(s.mouse,['protocol','encoding']);ensure(['NONE','X10','VT200','DRAG','ANY'].includes(s.mouse.protocol)&&['DEFAULT','SGR','SGR_PIXELS'].includes(s.mouse.encoding),'invalid_mouse');
}
function restore(t,s,version){
 const c=inspect(t,version);validate(s);ensure(prepared.has(t),'prepare_before_restore_required');
 ensure(t.cols===s.cols&&t.rows===s.rows,'restore_size_mismatch');
 ensure(prepared.get(t).writes===0&&!prepared.get(t).restored&&!t.element,'restore_requires_new_unopened_terminal');
 const h=c._inputHandler,bs=c._bufferService,cs=c.coreService;
 ensure(bs.buffers.normal.lines.length===s.rows&&bs.buffers.normal.x===0&&bs.buffers.normal.y===0,'restore_requires_fresh_terminal');
 for(const k of optionKeys)t.options[k]=copy(s.options[k]);
 const fill=(b,r)=>{
  b.lines.length=0;
  for(const l of r.lines){const line=b.getBlankLine(h._curAttrData,l.wrapped);line._data=Uint32Array.from(l.data);line.length=l.length;line._combined=copy(l.combined);line._extendedAttrs={};
   for(const [k,v] of Object.entries(l.extended)){const e=h._curAttrData.extended.clone();e.ext=v[0];e.urlId=v[1];line._extendedAttrs[k]=e;}
   b.lines.push(line);
  }
  for(const k of fields)b[k]=r[k];b.tabs=copy(r.tabs);b.savedCharset=copy(r.savedCharset)||undefined;putAttr(b.savedCurAttrData,r.savedAttr);
 };
 fill(bs.buffers.normal,s.normal);fill(bs.buffers.alt,s.alt);
 restoreLinks(c,s.links);const colorState=prepared.get(t);ensure(colorState,'prepare_before_restore_required');colorState.base=copy(s.palette.base);colorState.colors=copy(s.palette.colors);colorState.historyDropped=s.historyDropped;colorState.restored=true;
 // Use exact active pointer and emit only after both buffers are installed; public activation clears alt.
 const old=bs.buffers.active;bs.buffers._activeBuffer=s.active==='normal'?bs.buffers.normal:bs.buffers.alt;
 bs.buffers._onBufferActivate.fire({activeBuffer:bs.buffers.active,inactiveBuffer:old});
 h._activeBuffer=bs.buffers.active;bs._cachedBlankLine=undefined;
 putAttr(h._curAttrData,s.attr);putAttr(h._eraseAttrDataInternal,s.eraseAttr);
 cs.modes=copy(s.modes);cs.decPrivateModes=copy(s.decModes);cs.isCursorInitialized=s.cursorInitialized;cs.isCursorHidden=s.cursorHidden;
 c._charsetService._charsets=copy(s.charset.sets).map(x=>x||undefined);c._charsetService.glevel=s.charset.glevel;c._charsetService.charset=copy(s.charset.active)||undefined;
 h._parser.precedingJoinState=s.precedingJoinState;
 h._windowTitle=s.title;h._iconName=s.icon;h._windowTitleStack=copy(s.titleStack);h._iconNameStack=copy(s.iconStack);
 c.coreMouseService.activeProtocol=s.mouse.protocol;c.coreMouseService.activeEncoding=s.mouse.encoding;
 h._dirtyRowTracker.markAllDirty();
}
// Viewer is never a PTY responder. Preserve public input(...,true), keyboard and mouse events;
// parser DA/DSR paths use false. This private boundary needs real keyboard/WebView validation.
function suppressViewerReplies(t){if(prepared.has(t))prepared.get(t).viewer=true;const c=t._core.coreService,old=c.triggerDataEvent;
 c.triggerDataEvent=function(data,user=false){if(user)return old.call(this,data,true);};
 return ()=>{c.triggerDataEvent=old;};
}
function decodeSnapshot(json){ensure(typeof json==='string'&&new TextEncoder().encode(json).length<=8*1024*1024,'snapshot_too_large');const s=JSON.parse(json);validate(s);return s;}
const api={decodeSnapshot,prepare,capture,restore,validate,suppressViewerReplies,syncPalette,defaultPalette,FORMAT};
if(typeof module!=='undefined')module.exports=api;else root.TerminalSnapshot=api;
})(globalThis);
