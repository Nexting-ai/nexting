'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const {Terminal}=require('@xterm/headless');
const snap=require('../../private/snapshot.cjs');
const version=require('@xterm/headless/package.json').version;
const write=(t,s)=>new Promise(resolve=>t.write(s,resolve));
const make=(o={})=>snap.prepare(new Terminal({cols:20,rows:6,scrollback:32,allowProposedApi:true,...o}),version);
function observed(t){return {cols:t.cols,rows:t.rows,modes:t.modes,type:t.buffer.active.type,
 buffers:['normal','alternate'].map(name=>{const b=t.buffer[name];return {x:b.cursorX,y:b.cursorY,base:b.baseY,length:b.length,lines:Array.from({length:b.length},(_,i)=>{const l=b.getLine(i);return {wrapped:l.isWrapped,text:l.translateToString(false),cells:Array.from({length:l.length},(_,j)=>{const c=l.getCell(j);return [c.getChars(),c.getWidth(),c.getFgColorMode(),c.getFgColor(),c.getBgColorMode(),c.getBgColor(),c.isBold(),c.isItalic(),c.isUnderline(),c.isInverse(),c.isInvisible(),c.isDim(),c.isStrikethrough(),c.isOverline()];})};})};})};}
const E='\x1b';
const cases=[
 ['resize-original','中文12345678901234567890123456789','X',[12,8]],
 ['scroll-region-original','0\r\n1\r\n2\r\n3\r\n4'+E+'[2;4r'+E+'[4;1H','\nX'],
 ['saved-original','abc'+E+'7'+E+'[4;5H',E+'8X'],
 ['wrap-pending','12345678901234567890','X\bY'],
 ['nowrap',E+'[?7l12345678901234567890','XYZ'],
 ['origin',E+'[2;4r'+E+'[?6h'+E+'[2;4HX',E+'[3;1HY\nZ'],
 ['reverse-index',E+'[2;4r'+E+'[2;1H',E+'MZ'],
 ['save-attrs',E+'[1;38;2;2;3;4mabc'+E+'7'+E+'[0m'+E+'[4;5H',E+'8X'+E+'[2K'],
 ['save-charset',E+'(0lqk'+E+'7'+E+'(BABC',E+'8jmx'],
 ['g1-shift',E+')0\x0elqk','jmx\x0fabc'],
 ['tabs',E+'[3g'+E+'[1;4H'+E+'H\r','\tX\tY'],
 ['insert', '0123456789\r'+E+'[4h'+E+'[4C','中A'],
 ['erase-protected',E+'[1"qABC'+E+'[0"qDEF\r',E+'[?2KX'],
 ['extended-underline',E+'[4:3;58:2::10:20:30mabc','X'+E+'[2K'],
 ['alternate', 'normal'+E+'7'+E+'[?1049hALT'+E+'[2;5r'+E+'[3;4H'+E+'7','X'+E+'8Y'+E+'[?1049lZ'],
 ['alternate-resize','normal\r\n'+E+'[?1049h12345678901234567890',E+'[?1049lZ',[9,4]],
 ['history-save',Array.from({length:75},(_,i)=>i+'中文\r\n').join('')+E+'7'+E+'[2;3H',E+'8Z\r\n'],
 ['rep','abc',E+'[5b'],
 ['combining','a','\u0301\u0308Z'],
 ['wide-combining','中文','\u0301Z'],
 ['emoji','😀','\u200d👩Z'],
 ['mouse',E+'[?1003h'+E+'[?1006h'+E+'[?1004h',E+'[?1003$p'],
 ['bracketed',E+'[?2004h'+E+'[?1h'+E+'=',E+'[?2004$p'],
 ['cursor-style',E+'[?25l'+E+'[6 q','X'+E+'[?25h'],
 ['query',E+'[3;8H',E+'[6n'+E+'[c'+E+'[>c'+E+'P$qm'+E+'\\'],
 ['title-stack',E+']0;one\x07'+E+'[22;0t'+E+']0;two\x07',E+'[23;0t'],
 ['repeat-after-control','ABC'+E+'[2C',E+'[3b'],
 ['saved-after-resize',E+'[6;19H'+E+'7','X'+E+'8Y',[9,3]],
 ['soft-reset',E+'[4h'+E+'[?6h'+E+'[31mABC',E+'[!pXYZ'],
 ['full-reset',E+'[?1049hALT',E+'cXYZ'],
];
async function runCase(name,prefix,suffix,resize,opts={}){
 const a=make(opts);let b;
 try{await write(a,prefix);if(resize)a.resize(...resize);const state=snap.capture(a,version);b=make({...opts,cols:a.cols,rows:a.rows});snap.restore(b,JSON.parse(JSON.stringify(state)),version);
 assert.deepEqual(observed(b),observed(a),'initial public buffer');
 const qa=[],qb=[],ta=[],tb=[];a.onData(x=>qa.push(x));b.onData(x=>qb.push(x));a.onTitleChange(x=>ta.push(x));b.onTitleChange(x=>tb.push(x));
 for(const part of [suffix,'\r\nTAIL\t\x1b[2K\x1b[6n']){await write(a,part);await write(b,part);assert.deepEqual(observed(b),observed(a),'continuation');assert.deepEqual(qb,qa,'query replies');assert.deepEqual(tb,ta,'titles');}
 for(const size of [[13,5],[28,9],[8,3]]){a.resize(...size);b.resize(...size);await write(a,'中X\r\n');await write(b,'中X\r\n');assert.deepEqual(observed(b),observed(a),'later resize');}
 return {name,status:'PASS',snapshotBytes:Buffer.byteLength(JSON.stringify(state))};
 }catch(e){return {name,status:'FAIL',error:e.message.slice(0,1500)};}finally{a.dispose();b?.dispose();}
}
(async()=>{
 const out=[];for(const c of cases)out.push(await runCase(...c));
 // deterministic different contexts, snapshot after every 4 instructions; oracle remains uninterrupted.
 let seed=20261105;const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
 const atoms=['abc','中文','😀','\u0301','\r','\n','\t',E+'7',E+'8',E+'[2;4r',E+'[r',E+'[3;5H',E+'[31m',E+'[0m',E+'[4h',E+'[4l',E+'[?7h',E+'[?7l',E+'[?1049h',E+'[?1049l',E+'[2K',E+'[2J',E+'[2P',E+'[2@',E+'[2b',E+'M'];
 for(let n=0;n<60;n++){let p='',s='';for(let i=0;i<60;i++)p+=atoms[rand()%atoms.length];for(let i=0;i<15;i++)s+=atoms[rand()%atoms.length];out.push(await runCase('seeded-'+n,p,s,n%3===0?[10+rand()%16,4+rand()%7]:undefined));}
 for(const [name,prefix] of [['partial-csi',E+'[31'],['partial-osc',E+']0;unfinished'],['partial-dcs',E+'P$q'],['partial-utf8',new Uint8Array([0xe4,0xb8])],['partial-surrogate','\ud83d']]){const t=make();await write(t,prefix);let ok=false;try{snap.capture(t,version);}catch{ok=true;}out.push({name,status:ok?'PASS':'FAIL'});t.dispose();}
 const t=make();let mismatch=false;try{snap.capture(t,'6.1.0');}catch{mismatch=true;}out.push({name:'version-rejection',status:mismatch?'PASS':'FAIL'});t.dispose();
 const host=make(),viewer=make(),hq=[],vq=[];host.onData(x=>hq.push(x));viewer.onData(x=>vq.push(x));snap.suppressViewerReplies(viewer);await write(host,E+'[6n'+E+'[c');await write(viewer,E+'[6n'+E+'[c');viewer.input('user',true);out.push({name:'sole-query-responder-and-explicit-input',status:hq.length===2&&JSON.stringify(vq)==='["user"]'?'PASS':'FAIL',hostReplies:hq.length,viewerEvents:vq});host.dispose();viewer.dispose();
 const result={version,node:process.version,results:out,passed:out.filter(x=>x.status==='PASS').length,failed:out.filter(x=>x.status==='FAIL').length};
 fs.writeFileSync(require('node:path').join(process.env.TERMINAL_TEST_REPORT_DIR, 'test.json'),JSON.stringify(result,null,2));console.log(JSON.stringify({...result,results:out.filter(x=>x.status!=='PASS')},null,2));process.exitCode=result.failed?1:0;
})();
