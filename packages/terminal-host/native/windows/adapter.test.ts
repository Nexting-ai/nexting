import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import {NativeFrames,nativeFrame,NativeOutputWindow,readHelperReady,windowsChildEnvironment} from './adapter.js';
test('ConPTY helper environment excludes application credentials and Node injection',()=>{
 const env=windowsChildEnvironment({SystemRoot:'C:\\Windows',Path:'C:\\Windows\\System32',USERPROFILE:'C:\\Users\\fixture',NODE_OPTIONS:'--require=secret.js',NEXTING_TOKEN:'synthetic-token',AWS_SECRET_ACCESS_KEY:'synthetic-secret',TEMP:'C:\\Temp'});
 assert.deepEqual(env,{SystemRoot:'C:\\Windows',Path:'C:\\Windows\\System32',USERPROFILE:'C:\\Users\\fixture',TEMP:'C:\\Temp'});
});
test('reads the first helper readiness line and drains later stdout',()=>{
 const stdout=new PassThrough(),sids:string[]=[];
 readHelperReady(stdout,sid=>sids.push(sid),()=>assert.fail('valid readiness line rejected'));
 stdout.write(Buffer.from('{"type":"listening",'));
 assert.deepEqual(sids,[]);
 stdout.write(Buffer.concat([Buffer.from('"sid":"S-1-5-21"}\n'),Buffer.alloc(8192)]));
 stdout.end(Buffer.from('additional stdout'));
 assert.deepEqual(sids,['S-1-5-21']);
 assert.equal(stdout.listenerCount('data'),0);
 assert.equal(stdout.readableFlowing,true);
});
test('rejects invalid and oversized helper readiness before draining stdout',()=>{
 for(const firstLine of ['{"type":"listening","sid":"invalid"}', 'x'.repeat(4097)]){
  const stdout=new PassThrough();
  let failures=0;
  readHelperReady(stdout,()=>assert.fail('invalid readiness line accepted'),()=>{failures++;});
  stdout.write(Buffer.from(firstLine+'\n'));
  stdout.end(Buffer.from('{"type":"listening","sid":"S-1-5-21"}\n'));
  assert.equal(failures,1);
 }
});
test('native framing survives all splits and preserves binary UTF8 bytes',()=>{const bytes=Buffer.from('中文\u0000\u001b[31m');const frame=nativeFrame(0x81,0,bytes);for(let split=0;split<=frame.length;split++){const output:Buffer[]=[];const parser=new NativeFrames((type,id,p)=>{assert.equal(type,0x81);assert.equal(id,0);output.push(p);});parser.push(frame.subarray(0,split));parser.push(frame.subarray(split));assert.deepEqual(output,[bytes]);}});
test('coalesced replies preserve exact request identity',()=>{const ids:number[]=[];const parser=new NativeFrames((_type,id)=>ids.push(id));parser.push(Buffer.concat([nativeFrame(0x80,1,Buffer.from([1])),nativeFrame(0x80,2,Buffer.from([0]))]));assert.deepEqual(ids,[1,2]);});
test('rejects lengths before payload allocation',()=>{const parser=new NativeFrames(()=>assert.fail());assert.throws(()=>parser.push(Buffer.from([0xff,0xff,0xff,0xff])),/length/);assert.throws(()=>nativeFrame(2,1,Buffer.alloc(65537)),/length/);});

test('pause gates output synchronously while retained bytes consume bounded credit',()=>{
 const seen:string[]=[],credits:number[]=[];const window=new NativeOutputWindow(bytes=>seen.push(Buffer.from(bytes).toString()),()=>seen.push('EXIT'),bytes=>credits.push(bytes));
 window.receive(Buffer.from('one'));window.pause();window.receive(Buffer.from('two'));window.receive(Buffer.from('three'));window.exit({exitCode:0,signal:null});assert.deepEqual(seen,['one']);assert.deepEqual(credits,[3]);window.resume();assert.deepEqual(seen,['one','two','three','EXIT']);assert.equal(credits.reduce((a,b)=>a+b),11);
});
test('reentrant high water pause does not release more native credit',()=>{
 const seen:number[]=[],credits:number[]=[];const window=new NativeOutputWindow(bytes=>{seen.push(bytes.length);window.pause();},()=>{},bytes=>credits.push(bytes));window.receive(Buffer.alloc(16384));window.receive(Buffer.alloc(16384));assert.deepEqual(seen,[16384]);assert.deepEqual(credits,[]);window.resume();assert.deepEqual(seen,[16384,16384]);assert.deepEqual(credits,[]);
});
test('paused consumer refuses bytes beyond the preauthorized window',()=>{const window=new NativeOutputWindow(()=>assert.fail(),()=>{},()=>{});window.pause();window.receive(Buffer.alloc(65536));assert.throws(()=>window.receive(Buffer.from([1])),/credit_overflow/);});
