'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');const{Terminal}=require('@xterm/headless');const S=require('../../private/snapshot.cjs'),{Framer}=require('../../private/framer.cjs');
const write=(t,s)=>s?new Promise(r=>t.write(s,r)):Promise.resolve();const make=()=>S.prepare(new Terminal({cols:20,rows:6,scrollback:32,allowProposedApi:true}),'6.0.0');
const E='\x1b';const seqs=['中文😀e\u0301',E+'[31mABC'+E+'[0m',E+']0;abc\x07R',E+']0;abc'+E+'\\R',E+'P$qm'+E+'\\X',E+'(0lqk'+E+'(B',E+'[?1049hALT'+E+'[?1049l','\u009b31mXYZ','\u009d0;abc\u009cX',E+'[31\x18ABC',E+']0;title'+E+'[31mX',E+'[1\n'+E+'[31mX'];
const results=[];
(async()=>{
 for(const [i,seq]of seqs.entries())for(let cut=0,bytes=Buffer.from(seq);cut<=bytes.length;cut++){
 const h=make(),b=make(),direct=make(),f=new Framer();try{
  await write(h,f.push(bytes.subarray(0,cut)));const s=S.capture(h,'6.0.0');S.restore(b,s,'6.0.0');
  const tail=f.push(bytes.subarray(cut));await write(h,tail);await write(b,tail);await write(h,E+'[2b\r\nNEXT');await write(b,E+'[2b\r\nNEXT');
  assert.deepEqual(S.capture(b,'6.0.0'),S.capture(h,'6.0.0'));await write(direct,bytes);await write(direct,E+'[2b\r\nNEXT');assert.deepEqual(S.capture(h,'6.0.0'),S.capture(direct,'6.0.0'),'framed vs direct');results.push({name:`split-${i}-${cut}`,status:'PASS'});
 }catch(e){results.push({name:`split-${i}-${cut}`,status:'FAIL',error:e.message.slice(0,500)});}finally{h.dispose();b.dispose();direct.dispose();}}
 const f=new Framer();let r=f.push(Buffer.from(E+']0;'+'A'.repeat(65540)));assert.equal(r,'');assert.equal(f.pending,'');assert.equal(f.warnings,1);r=f.push(Buffer.from('\x07AFTER'));assert.equal(r,'AFTER');assert.equal(f.state,'ground');results.push({name:'oversized-osc-resumes-after-terminator',status:'PASS'});
 const c=new Framer();assert.equal(c.push(Buffer.from(E+']52;c;U0VDUkVU\x07OK')),'OK');assert.equal(c.push(Buffer.from(E+']52;c;U0VDUkVU'+E+'[31mOK')),E+'[31mOK');results.push({name:'osc52-filter',status:'PASS'});
 const t=make();await write(t,'SAFE');const good=S.capture(t,'6.0.0');t.dispose();
 const mutations=[s=>{s.engine='6.1.0';},s=>{s.cols=Infinity;},s=>{s.cols=401;},s=>{s.normal.x=-1;},s=>{s.normal.scrollBottom=999;},s=>{s.normal.lines[0].data[0]=0xffffffff;},s=>{s.normal.lines[0].data[0]=0x200000;},s=>{s.options.extra=1;},s=>{s.charset.glevel=900;},s=>{s.mouse.protocol='__proto__';},s=>{s.attr=[0];},s=>{s.title='X'.repeat(65537);},s=>{s.options.windowOptions={getWinSizePixels:true};},s=>{Object.defineProperty(s.normal.tabs,'__proto__',{value:{polluted:true},enumerable:true});}];
 for(const [i,mutate]of mutations.entries()){const b=make(),before=S.capture(b,'6.0.0'),bad=JSON.parse(JSON.stringify(good));mutate(bad);assert.throws(()=>S.restore(b,bad,'6.0.0'));assert.deepEqual(S.capture(b,'6.0.0'),before);b.dispose();results.push({name:'malformed-atomic-'+i,status:'PASS'});}
 const result={passed:results.filter(x=>x.status==='PASS').length,failed:results.filter(x=>x.status==='FAIL').length,results};fs.writeFileSync(require('node:path').join(process.env.TERMINAL_TEST_REPORT_DIR, 'boundaries.json'),JSON.stringify(result,null,2));console.log(JSON.stringify({...result,results:results.filter(x=>x.status==='FAIL')}));process.exitCode=result.failed?1:0;
})();
