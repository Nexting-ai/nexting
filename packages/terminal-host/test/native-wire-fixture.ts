import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {stripVTControlCharacters} from 'node:util';
import {
 CHANNELS, decodeFrame, encodeFrame, SnapshotAssembler, type Frame, type FrameHeader,
} from '@nexting/remote-terminal';
import type {Backend} from '../src/backend.js';
import {TerminalSessionManager} from '../src/manager.js';

/** Retain exact line content while ignoring shell cursor and bracketed-paste modes. */
export function terminalLines(output: string): string[] {
 return stripVTControlCharacters(output).split(/[\r\n]+/);
}

async function until(predicate: () => boolean, ms = 3000) {
 const end = performance.now() + ms;
 while (!predicate()) {
  if (performance.now() >= end) throw Error('native wire deadline');
  await delay(20);
 }
}

/** Runs the real PTY data path behind a synthetic, already-admitted local supervisor. */
export async function verifyNativeWire(backend: Backend) {
 const manager=new TerminalSessionManager({identity:{accountId:'synthetic',hostId:'synthetic-host'},osOwner:'synthetic-owner',osSession:'synthetic-login',clock:()=>0,backend});
 let revision=1n;const observe=()=>manager.trustedUpdate({kind:'osObservation',osOwner:'synthetic-owner',osSession:'synthetic-login',lock:'unlocked',available:true,transition:false,revision:revision++,observedAt:manager.monotonicNow()});
 await manager.trustedUpdate({kind:'policy',identity:manager.identity,version:1n,stopGeneration:0n,enabled:true,confirmedAt:manager.monotonicNow()});await observe();
 // This test measures native I/O/restoration, not OS-monitor freshness. Policy clocks are separately fault-tested.
 let context={...manager.identity,controllerId:'synthetic-controller',transportId:'synthetic-transport',scope:'terminal' as const,policyVersion:'1',stopGeneration:'0'};
 const frames:Frame[]=[];
 const connect=()=>manager.connect(context,(b,c)=>{frames.push(decodeFrame(b,c));return true;});
 let connection=await connect(),seq=0;
 const send=(command:Record<string,unknown>,payload?:Uint8Array)=>{const {accountId:_,controllerId:__,scope:___,...common}=context;return connection.receive(encodeFrame({...common,v:1,requestId:`r${++seq}`,...command} as FrameHeader,payload),CHANNELS.control);};
 const attach=async(id:string,expected:string)=>{
  const start=frames.length;await send({type:'attach',ptyId:id,expectedAttachEpoch:expected});
  const begin=frames.slice(start).find(f=>f.header.type==='snapshotBegin')?.header;if(begin?.type!=='snapshotBegin')throw Error('missing snapshot');
  const assembler=new SnapshotAssembler(context,{ptyId:id,attachEpoch:begin.attachEpoch});
  for(const frame of frames.slice(start))if(['snapshotBegin','snapshotChunk','snapshotEnd'].includes(frame.header.type))assembler.accept(frame);
  await assembler.finishVerified(async b=>createHash('sha256').update(b).digest('hex'));
  await send({type:'snapshotApplied',ptyId:id,attachEpoch:begin.attachEpoch,snapshotId:begin.snapshotId,cutOffset:begin.cutOffset});return begin;
 };
 try{
  await send({type:'create',profileId:'default',cols:80,rows:24});const created=frames.find(f=>f.header.type==='created')?.header;if(created?.type!=='created')throw Error('create failed');const id=created.ptyId;
  const first=await attach(id,'0');
  await send({type:'input',ptyId:id,attachEpoch:first.attachEpoch,inputSeq:'1'},Buffer.from("printf '%s%s\\n' MANAGER_ RESULT\r"));
  const output=()=>frames.filter(f=>f.header.type==='output').map(f=>Buffer.from(f.payload).toString()).join('');await until(()=>terminalLines(output()).includes('MANAGER_RESULT'));
  await send({type:'detach',ptyId:id,attachEpoch:first.attachEpoch});
  await connection.disconnect();
  context={...context,transportId:'synthetic-reconnect'};
  connection=await connect();
  const secondAttachStart=frames.length;
  const second=await attach(id,'2');assert(BigInt(second.cutOffset)>BigInt(first.cutOffset));
  await send({type:'resize',ptyId:id,attachEpoch:second.attachEpoch,resizeSeq:'1',cols:103,rows:37});
  const size=frames.find(frame=>frame.header.type==='sizeApplied')?.header;
  if(size?.type!=='sizeApplied')throw Error('resize not accepted');
  assert.deepEqual([size.cols,size.rows],[103,37]);
  const sequenceStart=frames.length;
  const sequenceOutput=()=>frames.slice(sequenceStart).filter(frame=>frame.header.type==='output').map(frame=>Buffer.from(frame.payload).toString()).join('');
  await send({type:'input',ptyId:id,attachEpoch:second.attachEpoch,inputSeq:'1'},Buffer.from('stty size; /usr/bin/seq 1 10000\r'));
  await until(()=>terminalLines(sequenceOutput()).includes('10000'),5000);
  const lines=terminalLines(sequenceOutput());
  assert(lines.includes('37 103'));
  const numbers=lines.filter(line=>/^[0-9]+$/.test(line)).map(Number);
  assert.deepEqual(numbers,Array.from({length:10000},(_,index)=>index+1));
  let nextOffset=BigInt(second.cutOffset);
  for(const frame of frames.slice(secondAttachStart)){
   if(frame.header.type!=='output')continue;
   assert.equal(BigInt(frame.header.offset),nextOffset);
   nextOffset+=BigInt(frame.payload.length);
  }
  const outputFrames=frames.slice(sequenceStart).filter(frame=>frame.header.type==='output').length;
  console.log('sustained_output',JSON.stringify({lines:numbers.length,frames:outputFrames,bytes:String(nextOffset-BigInt(second.cutOffset))}));
  assert(outputFrames<=512,`ordinary PTY output was fragmented into ${outputFrames} frames`);
  await send({type:'outputAck',ptyId:id,attachEpoch:second.attachEpoch,nextOffset:String(nextOffset)});
  await send({type:'input',ptyId:id,attachEpoch:second.attachEpoch,inputSeq:'2'},Buffer.from("printf '%s%s\\n' FINAL_ RESULT; exit\r"));
  await until(()=>frames.some(f=>f.header.type==='exited'));assert(terminalLines(output()).includes('FINAL_RESULT'));
  const list=await manager.localList();assert(list.sessions.every(s=>s.state==='stopping'));
 }catch(error){console.error('manager_integration_failure',error);throw error;}finally{const receipts=await manager.stopAll();console.log('manager_cleanup',JSON.stringify(receipts));assert(receipts.every(r=>r.confirmed),JSON.stringify(receipts));}
}
