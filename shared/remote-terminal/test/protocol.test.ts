import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { addOffset, assertContext, assertDirection, CHANNELS, decodeFrame, encodeFrame, LIMITS, uint64, validateHeader, type Common, type FrameHeader } from '../src/protocol.js';
import { AttachmentBarrier, InputSequence, SnapshotAssembler } from '../src/restoration.js';
const base: Common = {v:1,requestId:'r1',transportId:'t1',hostId:'h1',managerEpoch:'m1',policyVersion:'1',stopGeneration:'0'};
const attachment = {ptyId:'p1',attachEpoch:'2'};
const context = {...base,accountId:'a1',controllerId:'c1',scope:'terminal' as const};
const encode = new TextEncoder();
const digest = async (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const output = (offset: string): Extract<FrameHeader,{type:'output'}> => ({...base,...attachment,type:'output',offset});
test('uint64 rejects loss, coercion, signs, leading zero and overflow',()=>{
  for(const v of [1,-1,1.5,'01','-1','+1','1.0',' 1','18446744073709551616',null]) assert.throws(()=>uint64(v));
  assert.equal(uint64('18446744073709551615'),'18446744073709551615');
  assert.equal(addOffset('9007199254740993',2),'9007199254740995');
  assert.throws(()=>addOffset('18446744073709551615',1));
});
test('canonical fixtures round-trip exact bytes',()=>{
  const fixtures = JSON.parse(readFileSync(new URL('../fixtures/wire-v1.json',import.meta.url),'utf8')) as {header:FrameHeader;frameHex:string;payloadHex:string}[];
  for(const f of fixtures){ const channel = f.header.type==='output'?CHANNELS.output:CHANNELS.control;
    const frame=decodeFrame(Buffer.from(f.frameHex,'hex'),channel); assert.deepEqual(frame.header,f.header);
    assert.equal(Buffer.from(frame.payload).toString('hex'),f.payloadHex);
    assert.equal(Buffer.from(encodeFrame(frame.header,frame.payload)).toString('hex'),f.frameHex);
  }
});
test('reject extra privilege fields, unsupported commands, invalid size and auth purpose',()=>{
  const create = {...base,type:'create',profileId:'default',cols:80,rows:24};
  for(const extra of [{owner:'other'},{role:'host'},{password:'secret'},{cols:401},{rows:1},{policyVersion:'18446744073709551616'},{type:'exec'}]) assert.throws(()=>validateHeader({...create,...extra}));
  assert.throws(()=>validateHeader({...base,type:'authRequest',purpose:'takeover'}));
  assert.throws(()=>validateHeader({...base,type:'authRequest',purpose:'access',ptyId:'p1'}));
  assert.throws(()=>validateHeader({...base,type:'rename',ptyId:'p1',name:'abc\x1b[0m'}));
});
test('native-only secret frames cannot enter JS encode/decode',()=>{
  for(const header of [ {...base,type:'authSubmit',challengeId:'q1',nativeSecretRef:'s1'}, {...base,type:'nativeAuthSubmit',challengeId:'q1',lockEpoch:'2'} ] as FrameHeader[]){
    assert.throws(()=>encodeFrame(header),/native_only/);
    const json=encode.encode(JSON.stringify(header)),bytes=new Uint8Array(8+json.length+1),v=new DataView(bytes.buffer);
    v.setUint32(0,bytes.length-4);v.setUint32(4,json.length);bytes.set(json,8);bytes[bytes.length-1]=42;
    assert.throws(()=>decodeFrame(bytes,CHANNELS.control),/native_only/);
  }
});
test('framing rejects truncation, trailing bytes, lengths, channel confusion and invalid UTF8',()=>{
  const h={...base,type:'input',...attachment,inputSeq:'1'} as const;
  const good=encodeFrame(h,encode.encode('中文'));
  for(let i=0;i<good.length;i++) assert.throws(()=>decodeFrame(good.slice(0,i),CHANNELS.control));
  assert.throws(()=>decodeFrame(new Uint8Array([...good,0]),CHANNELS.control));
  assert.throws(()=>decodeFrame(good,CHANNELS.output));
  const bad=good.slice();bad[8]=255; assert.throws(()=>decodeFrame(bad,CHANNELS.control));
  assert.throws(()=>encodeFrame(h,new Uint8Array(LIMITS.input+1)));
  assert.throws(()=>encodeFrame({...base,type:'list'},new Uint8Array(1)));
  assert.throws(()=>encodeFrame(output('0'),new Uint8Array(LIMITS.output)));
});
test('owner/transport/epoch and direction remain external authority',()=>{
  assertContext(output('0'),context);
  for(const key of ['hostId','transportId','managerEpoch','policyVersion','stopGeneration'] as const) assert.throws(()=>assertContext({...output('0'),[key]:'other'},context));
  assert.throws(()=>assertDirection(output('0'),'controller'));
  assert.throws(()=>assertDirection({...base,type:'create',profileId:'default',cols:80,rows:24},'host'));
});
function begin(bytes: Uint8Array): Extract<FrameHeader,{type:'snapshotBegin'}> {return {...base,...attachment,type:'snapshotBegin',snapshotId:'s1',cutOffset:'20',totalBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),historyDropped:'0',engine:'6.0.0',cols:80,rows:24};}
test('snapshot assembly validates every cut and hash only after end',async()=>{
  const bytes=encode.encode('{"text":"中文"}');
  for(let split=1;split<bytes.length;split++){
    const a=new SnapshotAssembler(context,attachment);a.accept({header:begin(bytes),payload:new Uint8Array()});
    a.accept({header:{...base,...attachment,type:'snapshotChunk',snapshotId:'s1',chunkOffset:0},payload:bytes.slice(0,split)});
    a.accept({header:{...base,...attachment,type:'snapshotChunk',snapshotId:'s1',chunkOffset:split},payload:bytes.slice(split)});
    await assert.rejects(a.finishVerified(digest),/snapshot_incomplete/);
    a.accept({header:{...base,...attachment,type:'snapshotEnd',snapshotId:'s1'},payload:new Uint8Array()});
    assert.deepEqual((await a.finishVerified(digest)).bytes,bytes);
  }
});
test('snapshot duplicates, overflow, stale epoch, mismatch hash fail closed',async()=>{
  const bytes=encode.encode('abcd');
  for(const changed of [{chunkOffset:1},{snapshotId:'wrong'},{attachEpoch:'3'},{transportId:'t2'}]) {
    const a=new SnapshotAssembler(context,attachment);a.accept({header:begin(bytes),payload:new Uint8Array()});
    assert.throws(()=>a.accept({header:{...base,...attachment,type:'snapshotChunk',snapshotId:'s1',chunkOffset:0,...changed},payload:bytes}));
    await assert.rejects(a.finishVerified(digest));
  }
  const a=new SnapshotAssembler(context,attachment);a.accept({header:begin(bytes),payload:new Uint8Array()});
  a.accept({header:{...base,...attachment,type:'snapshotChunk',snapshotId:'s1',chunkOffset:0},payload:encode.encode('xxxx')});
  a.accept({header:{...base,...attachment,type:'snapshotEnd',snapshotId:'s1'},payload:new Uint8Array()});
  await assert.rejects(a.finishVerified(digest),/snapshot_hash/);
});
test('ready overtaking output never opens input before snapshot and delta completion',()=>{
  const a=new AttachmentBarrier(context,attachment,'s1','20');a.setPolicyCurrent(true);
  a.receiveReady({...base,...attachment,type:'ready',nextOffset:'25'});assert.equal(a.canInput,false);
  a.snapshotApplied('s1','20');assert.equal(a.canInput,false);
  a.outputApplied(output('20'),5);assert.equal(a.canInput,true);assert.equal(a.nextInputSeq(),'1');
  a.setPolicyCurrent(false);assert.equal(a.canInput,false);assert.throws(()=>a.nextInputSeq());
  assert.throws(()=>a.receiveReady({...base,...attachment,type:'ready',nextOffset:'25'}));
});
test('gaps close attachment; reconnect never replays input sequence or old ready',()=>{
  const a=new AttachmentBarrier(context,attachment,'s1','0');a.snapshotApplied('s1','0');
  assert.throws(()=>a.outputApplied(output('1'),5),/output_gap/);a.setPolicyCurrent(true);assert.equal(a.canInput,false);
  const b=new AttachmentBarrier({...context,transportId:'t2'},{...attachment,attachEpoch:'3'},'s2','0');
  assert.throws(()=>b.receiveReady({...base,...attachment,type:'ready',nextOffset:'0'}));assert.throws(()=>b.nextInputSeq());
  const seq=new InputSequence();assert.equal(seq.accept('1'),'new');assert.equal(seq.accept('1'),'duplicate');assert.throws(()=>seq.accept('3'));assert.equal(seq.accept('2'),'new');
});
test('duplicate JSON keys including escaped spellings are rejected consistently',()=>{
  const json=JSON.stringify({...base,type:'list'}).replace('"v":1','"v":1,"\\u0076":1');
  const header=encode.encode(json),bytes=new Uint8Array(8+header.length),view=new DataView(bytes.buffer);
  view.setUint32(0,bytes.length-4);view.setUint32(4,header.length);bytes.set(header,8);
  assert.throws(()=>decodeFrame(bytes,CHANNELS.control),/duplicate_key/);
});
test('identity rejection and overflow permanently close a previously ready barrier',()=>{
  const ready = (cut='0') => {
    const a=new AttachmentBarrier(context,attachment,'s1',cut);
    a.setPolicyCurrent(true);a.snapshotApplied('s1',cut);
    a.receiveReady({...base,...attachment,type:'ready',nextOffset:cut});
    assert.equal(a.canInput,true);return a;
  };
  for(const changed of [{transportId:'stale'},{attachEpoch:'3'},{policyVersion:'2'},{nextOffset:'18446744073709551616'}]) {
    const a=ready();assert.throws(()=>a.receiveReady({...base,...attachment,type:'ready',nextOffset:'0',...changed}));
    a.setPolicyCurrent(true);assert.equal(a.canInput,false);
  }
  const a=ready('18446744073709551615');
  assert.throws(()=>a.outputApplied(output('18446744073709551615'),1),/invalid_uint64/);
  assert.equal(a.canInput,false);
  const b=ready();assert.throws(()=>b.snapshotApplied('wrong','0'));assert.equal(b.canInput,false);
});
test('old digest rejection cannot reset a replacement snapshot',async()=>{
  const a=new SnapshotAssembler(context,attachment),bytes=encode.encode('abcd');
  const complete=()=>{
    a.accept({header:begin(bytes),payload:new Uint8Array()});
    a.accept({header:{...base,...attachment,type:'snapshotChunk',snapshotId:'s1',chunkOffset:0},payload:bytes});
    a.accept({header:{...base,...attachment,type:'snapshotEnd',snapshotId:'s1'},payload:new Uint8Array()});
  };
  for(const fail of [false,true]) {
    complete();let release!: (hash:string)=>void;
    const pending=a.finishVerified(()=>new Promise(resolve=>{release=resolve;}));
    a.reset();complete();release(fail?'bad':await digest(bytes));
    await assert.rejects(pending,fail?/snapshot_hash/:/attachment_fenced/);
    assert.deepEqual((await a.finishVerified(digest)).bytes,bytes);
  }
});
test('pre-admission native envelope cannot enter the application JS protocol',()=>{
  const f=JSON.parse(readFileSync(new URL('../fixtures/admission-v1.json',import.meta.url),'utf8')) as {header:unknown;frameHex:string};
  assert.throws(()=>validateHeader(f.header),/invalid_header/);
  assert.throws(()=>decodeFrame(Buffer.from(f.frameHex,'hex'),CHANNELS.control),/invalid_header/);
  const bytes=Buffer.from(f.frameHex,'hex');assert.equal(bytes.readUInt32BE(0),bytes.length-4);
  assert.deepEqual(JSON.parse(bytes.subarray(8).toString('utf8')),f.header);
  assert.equal(bytes.readUInt32BE(4),bytes.length-8);
});

test('exited requires exact uint64 final nextOffset and carries no payload',()=>{
 const exited={...base,...attachment,type:'exited',exitCode:0,signal:null};
 assert.throws(()=>validateHeader(exited),/invalid_header/);
 for(const nextOffset of ['-1','01','18446744073709551616',9007199254740993,null])assert.throws(()=>validateHeader({...exited,nextOffset}),/invalid_header/);
 const header=validateHeader({...exited,nextOffset:'18446744073709551615'});assert.deepEqual(decodeFrame(encodeFrame(header),CHANNELS.control).header,header);
 assert.throws(()=>encodeFrame(header,new Uint8Array([1])),/unexpected_payload/);
});
