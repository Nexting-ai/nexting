import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {TerminalSessionManager} from '../src/manager.js';
import {SupervisorEndpoint} from '../src/supervisor.js';
import {TerminalController} from '../../../shared/remote-terminal/src/controller.js';
import type {Backend,BackendSession,Exit,StopReceipt} from '../src/backend.js';
import {CHANNELS,decodeFrame,encodeFrame,type Channel,type Frame,type FrameHeader,type AuthenticatedContext} from '@nexting/remote-terminal';
class FakeBackend implements Backend {
 sessions:{io:BackendSession;output:(b:Uint8Array)=>void;exit:(e:Exit)=>void;writes:string[];activated:boolean;stops:number}[]=[];
 receipt:StopReceipt={confirmed:true,reason:'test',elapsedMs:1};
 async create(_size:unknown,events:{output(b:Uint8Array):void;exit(e:Exit):void}){
  const entry={io:null as unknown as BackendSession,...events,writes:[] as string[],activated:false,stops:0};
  entry.io={pid:100+this.sessions.length,shell:'/bin/zsh',write:b=>{entry.writes.push(Buffer.from(b).toString());},resize:()=>{},pause:()=>{},resume:()=>{},activate:async()=>{entry.activated=true;},stop:async()=>{entry.stops++;return this.receipt;}};
  this.sessions.push(entry);return entry.io;
 }
}
async function fixture(){
 let now=0,revision=1n;const backend=new FakeBackend();const manager=new TerminalSessionManager({identity:{accountId:'a',hostId:'h'},osOwner:'uid501',osSession:'login1',backend,clock:()=>now,scrollback:100});
 await manager.trustedUpdate({kind:'policy',identity:manager.identity,version:1n,stopGeneration:0n,enabled:true,confirmedAt:now});
 const observe=()=>manager.trustedUpdate({kind:'osObservation',osOwner:'uid501',osSession:'login1',available:true,lock:'unlocked',transition:false,revision:revision++,observedAt:now});await observe();
 const connect=async(name:string)=>{const frames:Frame[]=[];const context:AuthenticatedContext={...manager.identity,controllerId:name,transportId:`transport-${name}`,scope:'terminal',policyVersion:'1',stopGeneration:'0'};
  const handle=await manager.connect(context,(b,c)=>{frames.push(decodeFrame(b,c));return true;});let counter=0;
  const send=async(command:Record<string,unknown>,payload?:Uint8Array,requestId=`r${++counter}`)=>{const {accountId:_,controllerId:__,scope:___,...common}=context;await handle.receive(encodeFrame({...common,v:1,requestId,...command} as FrameHeader,payload),CHANNELS.control);};
  const create=async()=>{await send({type:'create',cols:80,rows:24,profileId:'default'});const f=frames.at(-1)!.header;assert.equal(f.type,'created');return (f as Extract<FrameHeader,{type:'created'}>).ptyId;};
  const attach=async(id:string,expected='0')=>{await send({type:'attach',ptyId:id,expectedAttachEpoch:expected});const begin=frames.findLast(f=>f.header.type==='snapshotBegin')!.header as Extract<FrameHeader,{type:'snapshotBegin'}>;await send({type:'snapshotApplied',ptyId:id,attachEpoch:begin.attachEpoch,snapshotId:begin.snapshotId,cutOffset:begin.cutOffset});return begin.attachEpoch;};
  return {frames,context,handle,send,create,attach};};
 return {manager,backend,connect,observe,setNow:(v:number)=>{now=v;}};
}
const wait=()=>new Promise(r=>setTimeout(r,15));
test('idle quit checks for newly launched jobs before closing admission', async () => {
 const { manager, backend, connect } = await fixture();
 const controller = await connect('quit');
 assert.deepEqual((await manager.localList()).sessions, []);
 await controller.create();
 assert.equal(await manager.stopIfIdle(), false);
 assert.equal(backend.sessions[0]!.stops, 0);
 assert.equal((await manager.stopAll())[0]!.confirmed, true);
 assert.equal(await manager.stopIfIdle(), true);
 await assert.rejects(connect('after-quit'), /stops_pending/);
});

test('an idle quit blocks new terminal sessions before the manager exits', async () => {
 const { manager, backend, connect } = await fixture();
 await connect('already-connected');
 assert.equal(await manager.stopIfIdle(), true);
 await assert.rejects(connect('late-connection'), /stops_pending/);
 assert.equal(backend.sessions.length, 0);
});

test('controller can repeatedly switch among three running sessions and send input',async()=>{
 const f=await fixture(),host=await f.connect('switcher');
 const sessions=[await host.create(),await host.create(),await host.create()];
 host.frames.length=0;
 const commands:{bytes:Uint8Array;channel:Channel}[]=[];
 let request=0;
 const controller=new TerminalController({
  context:host.context,id:()=>`switch-${++request}`,changed:()=>{},challenge:()=>{},
  send:(bytes,channel)=>{commands.push({bytes,channel});return true;},
  digest:async bytes=>createHash('sha256').update(bytes).digest('hex'),
  restore:async()=>({write:async()=>{},setInputEnabled:()=>{},dispose:()=>{}}),
 });
 async function deliverFrames(){
  for(let step=0;commands.length||host.frames.length;step++){
   assert(step<64,'terminal frames did not settle');
   const command=commands.shift();
   if(command)await host.handle.receive(command.bytes,command.channel);
   for(const frame of host.frames.splice(0)){
    const output=['snapshotBegin','snapshotChunk','snapshotEnd','output'].includes(frame.header.type);
    await controller.receive(encodeFrame(frame.header,frame.payload),output?CHANNELS.output:CHANNELS.control);
   }
  }
 }
 try{
  controller.start();await deliverFrames();
  const expectedWrites:string[][]=[[],[],[]];
  for(const [step,index] of [0,1,0,2,1,2,2,0].entries()){
   const session=controller.current.sessions.find(row=>row.ptyId===sessions[index]);
   assert(session);
   controller.attach(session);await deliverFrames();
   assert.equal(controller.current.selected,session.ptyId);
   assert.equal(controller.current.status,'ready',`switch ${step}: ${controller.current.reason}`);
   const input=`marker-${step}`;
   controller.input(Buffer.from(input));await deliverFrames();
   expectedWrites[index]!.push(input);
  }
  assert.deepEqual(f.backend.sessions.map(session=>session.writes),expectedWrites);
  const second=controller.current.sessions.find(row=>row.ptyId===sessions[1]);
  const third=controller.current.sessions.find(row=>row.ptyId===sessions[2]);
  assert(second&&third);
  controller.attach(second);
  assert.throws(()=>controller.input(Buffer.from('while switching')),/input_gate_closed/);
  controller.attach(third);await deliverFrames();
  assert.equal(controller.current.selected,third.ptyId);
  assert.equal(controller.current.status,'ready');
  assert.deepEqual(f.backend.sessions.map(session=>session.writes),expectedWrites);
 }finally{
  controller.dispose();await host.handle.disconnect();await f.manager.stopAll();
 }
});
test('create idempotency/conflict, snapshot input barrier, uncertain ACK duplicate and per-session detach',async()=>{
 const f=await fixture(),c=await f.connect('one');
 const create={type:'create',cols:80,rows:24,profileId:'default'};await c.send(create,undefined,'create1');const id=(c.frames.at(-1)!.header as {ptyId:string}).ptyId;
 await c.send(create,undefined,'create1');assert.equal(f.backend.sessions.length,1);
 await c.send({...create,cols:81},undefined,'create1');assert.equal((c.frames.at(-1)!.header as {code:string}).code,'create_conflict');
 await c.send({type:'attach',ptyId:id,expectedAttachEpoch:'0'});
 await c.send({type:'input',ptyId:id,attachEpoch:'1',inputSeq:'1'},Buffer.from('echo once'));
 assert.equal(f.backend.sessions[0]!.writes.length,0);
 const snap=c.frames.findLast(f=>f.header.type==='snapshotBegin')!.header as Extract<FrameHeader,{type:'snapshotBegin'}>;
 await c.send({type:'snapshotApplied',ptyId:id,attachEpoch:'1',snapshotId:snap.snapshotId,cutOffset:snap.cutOffset});
 const input={type:'input',ptyId:id,attachEpoch:'1',inputSeq:'1'};await c.send(input,Buffer.from('echo once'));await c.send(input,Buffer.from('echo once'));await c.send(input,Buffer.from('evil'));
 assert.deepEqual(f.backend.sessions[0]!.writes,['echo once']);
 const second=await c.create();await c.attach(second);await c.send({type:'detach',ptyId:id,attachEpoch:'1'});
 await c.send({type:'input',ptyId:second,attachEpoch:'1',inputSeq:'1'},Buffer.from('second'));
 assert.deepEqual(f.backend.sessions[1]!.writes,['second']);assert.equal(f.backend.sessions[0]!.stops,0);
 await f.manager.stopAll();
});
test('explicit verified takeover fences old epoch, reconnect never replays input',async()=>{
 const f=await fixture(),a=await f.connect('a'),b=await f.connect('b');const id=await a.create();await a.attach(id);
 await b.send({type:'takeover',ptyId:id,expectedAttachEpoch:'1'});assert.equal((b.frames.at(-1)!.header as {code:string}).code,'takeover_verification_required');
 const challenge=await f.manager.prepareChallenge(b.context.transportId,{kind:'takeover',ptyId:id,expectedAttachEpoch:1n});await f.manager.nativeAuthResult(challenge,'success');
 await b.send({type:'takeover',ptyId:id,expectedAttachEpoch:'1'});
 await a.send({type:'input',ptyId:id,attachEpoch:'1',inputSeq:'1'},Buffer.from('stale'));assert.equal(f.backend.sessions[0]!.writes.length,0);
 assert(a.frames.some(f=>f.header.type==='accessSuspended'));
 await b.handle.disconnect();assert.equal(f.backend.sessions[0]!.stops,0);await f.manager.stopAll();
});
test('stale policy/lock gates I/O without killing; natural exit no history reattach',async()=>{
 const f=await fixture(),c=await f.connect('a');const id=await c.create();await c.attach(id);
 f.setNow(1001);await c.send({type:'input',ptyId:id,attachEpoch:'1',inputSeq:'1'},Buffer.from('no'));assert.equal(f.backend.sessions[0]!.writes.length,0);assert.equal(f.backend.sessions[0]!.stops,0);
 await f.observe();await c.attach(id,'2');f.backend.sessions[0]!.exit({exitCode:0,signal:null});await wait();
 await c.send({type:'attach',ptyId:id,expectedAttachEpoch:'3'});assert.equal((c.frames.at(-1)!.header as {code:string}).code,'pty_not_running');
 await c.send({type:'list'});const last=c.frames.at(-1)!.header;assert.equal(last.type,'listed');if(last.type==='listed')assert.deepEqual(last.sessions,[]);
 await f.manager.stopAll();
});
test('stop-first policy rejects late native success and only confirms actual backend receipt',async()=>{
 const f=await fixture(),c=await f.connect('a');const id=await c.create();await c.attach(id);
 const challenge=await f.manager.prepareChallenge(c.context.transportId,{kind:'takeover',ptyId:id,expectedAttachEpoch:1n});f.backend.receipt={confirmed:false,reason:'unknown',elapsedMs:5000};
 await f.manager.trustedUpdate({kind:'policy',identity:f.manager.identity,version:2n,stopGeneration:1n,enabled:false,confirmedAt:0});
 await assert.rejects(f.manager.nativeAuthResult(challenge,'success'));await wait();
 const receipts=await f.manager.stopAll();assert.equal(receipts[0]!.confirmed,false);assert.equal(f.backend.sessions[0]!.stops,2); // explicit stopAll retries unknown, never turns it into success
});
test('slow viewer is detached at bounded delta backlog; PTY remains alive',async()=>{
 const f=await fixture(),c=await f.connect('a');const id=await c.create();await c.attach(id);
 for(let i=0;i<18;i++){f.backend.sessions[0]!.output(Buffer.alloc(65536,65));await wait();}
 assert(c.frames.some(f=>f.header.type==='accessSuspended'&&f.header.reason==='output_resync_required'));assert.equal(f.backend.sessions[0]!.stops,0);await f.manager.stopAll();
});
test('wrong owner/context and malformed wire cannot spawn',async()=>{
 const f=await fixture();await assert.rejects(f.manager.connect({accountId:'other',hostId:'h',managerEpoch:f.manager.identity.managerEpoch,controllerId:'a',transportId:'t',scope:'terminal',policyVersion:'1',stopGeneration:'0'},()=>true));
 const c=await f.connect('a');await assert.rejects(c.handle.receive(Buffer.from('{}'),CHANNELS.control));assert.equal(f.backend.sessions.length,0);await f.manager.stopAll();
});
test('per-PTY Cloud stop preserves other session, off-on cannot rescue old stop, old epoch stays unknown',async()=>{
 const f=await fixture(),c=await f.connect('a');const one=await c.create(),two=await c.create();
 const intent={stopId:'stop-one',managerEpoch:f.manager.identity.managerEpoch,ptyId:one,stopGeneration:'1'};
 await f.manager.applyPolicyReceipt({newSessionsAllowed:true,version:'2',stopGeneration:'1',enabled:true,confirmedAt:0,pendingStops:[intent]});await wait();
 assert.equal(f.backend.sessions[0]!.stops,1);assert.equal(f.backend.sessions[1]!.stops,0);assert.equal(f.manager.stopIntentReceipts()[0]!.status,'terminated');
 await f.manager.applyPolicyReceipt({newSessionsAllowed:true,version:'2',stopGeneration:'1',enabled:true,confirmedAt:0,pendingStops:[]});
 const all={stopId:'all',managerEpoch:f.manager.identity.managerEpoch,ptyId:null,stopGeneration:'2'};
 await f.manager.applyPolicyReceipt({newSessionsAllowed:true,version:'3',stopGeneration:'2',enabled:false,confirmedAt:0,pendingStops:[all]});
 await f.manager.applyPolicyReceipt({newSessionsAllowed:true,version:'4',stopGeneration:'2',enabled:true,confirmedAt:0,pendingStops:[all]});await wait();assert.equal(f.backend.sessions[1]!.stops,1);
 await f.manager.applyPolicyReceipt({newSessionsAllowed:true,version:'5',stopGeneration:'3',enabled:true,confirmedAt:0,pendingStops:[{stopId:'old',managerEpoch:'previous-epoch',ptyId:'old-session',stopGeneration:'3'}]});
 assert.equal(f.manager.stopIntentReceipts().find(r=>r.stopId==='old')!.status,'unknown');await f.manager.stopAll();assert(one!==two);
});
test('a new manager admits an enabled baseline with completed stops and rejects later uncovered generations',async()=>{
 const manager=new TerminalSessionManager({identity:{accountId:'a',hostId:'h'},osOwner:'uid501',osSession:'login1',backend:new FakeBackend(),clock:()=>0});
 const baseline={newSessionsAllowed:true,version:'8',stopGeneration:'4',enabled:true,confirmedAt:0,pendingStops:[]};
 await manager.applyPolicyReceipt(baseline);
 const handle=await manager.connect({...manager.identity,controllerId:'controller',transportId:'transport',scope:'terminal',policyVersion:'8',stopGeneration:'4'},()=>true);
 await assert.rejects(manager.applyPolicyReceipt({...baseline,version:'9',stopGeneration:'5'}),/missing_stop_intent/);
 await handle.disconnect();
});
test('an OS observation can predate the manager process without extending its freshness',async t=>{
 t.mock.method(performance,'now',()=>20);
 const manager=new TerminalSessionManager({identity:{accountId:'a',hostId:'h'},osOwner:'uid501',osSession:'login1',backend:new FakeBackend()});
 const endpoint=new SupervisorEndpoint(manager);
 const observation={kind:'osObservation',osOwner:'uid501',osSession:'login1',available:true,lock:'unlocked',transition:false};
 const replies:unknown[]=[];
 const send=(reply:unknown)=>{replies.push(reply);return true;};
 await endpoint.request({ ...observation, requestId:'fresh', revision:'1', sourceAgeMs:40 },send);
 await endpoint.request({ ...observation, requestId:'stale', revision:'2', sourceAgeMs:1000 },send);
 assert.deepEqual(replies,[{requestId:'fresh',ok:true},{requestId:'stale',ok:false,error:'request_rejected'}]);
});
test('native result is emitted; IPC loss revokes grant without stopping tasks',async()=>{
 const f=await fixture(),c=await f.connect('a');const id=await c.create();await c.attach(id);
 const challenge=await f.manager.prepareChallenge(c.context.transportId,{kind:'takeover',ptyId:id,expectedAttachEpoch:1n});
 await f.manager.nativeAuthResult(challenge,'success');assert(c.frames.some(f=>f.header.type==='authResult'&&f.header.outcome==='success'));
 await f.manager.nativeDisconnected();await c.send({type:'list'});assert.equal((c.frames.at(-1)!.header as {code:string}).code,'lock_state_unknown');assert.equal(f.backend.sessions[0]!.stops,0);await f.manager.stopAll();
});
test('stopAll closes admission and input throws are uncertain, never duplicated',async()=>{
 const f=await fixture(),c=await f.connect('a');const id=await c.create();await c.attach(id);let attempts=0;
 f.backend.sessions[0]!.io.write=()=>{attempts++;throw Error('pipe uncertain');};
 const command={type:'input',ptyId:id,attachEpoch:'1',inputSeq:'1'};await c.send(command,Buffer.from('x'));await c.send(command,Buffer.from('x'));assert.equal(attempts,1);
 await f.manager.stopAll();await assert.rejects(f.connect('late'));
});
test('bounded list pagination requires whole-list completion and binds cursor to peer',async()=>{
 const f=await fixture(),a=await f.connect('a'),b=await f.connect('b');
 for(let i=0;i<37;i++)await a.create();
 await a.send({type:'list'});const first=a.frames.at(-1)!.header;assert.equal(first.type,'listed');if(first.type!=='listed')throw Error('missing list');assert(first.nextCursor);assert.equal(first.sessions.length,16);
 await b.send({type:'list',cursor:first.nextCursor});assert.equal((b.frames.at(-1)!.header as {code:string}).code,'invalid_list_cursor');
 const ids=first.sessions.map(s=>s.ptyId);let cursor:string|undefined=first.nextCursor;
 while(cursor){await a.send({type:'list',cursor});const page=a.frames.at(-1)!.header;if(page.type!=='listed')throw Error('missing page');ids.push(...page.sessions.map(s=>s.ptyId));cursor=page.nextCursor;}
 assert.equal(ids.length,37);assert.equal(new Set(ids).size,37);await f.manager.stopAll();
});
test('maximum confirmed bracketed paste fits burst while average rate remains bounded',async()=>{
 const f=await fixture(),c=await f.connect('a');const id=await c.create();await c.attach(id);
 const paste=Buffer.concat([Buffer.from('\x1b[200~'),Buffer.alloc(65536,65),Buffer.from('\x1b[201~')]);let seq=0;
 for(let off=0;off<paste.length;off+=4096)await c.send({type:'input',ptyId:id,attachEpoch:'1',inputSeq:String(++seq)},paste.subarray(off,off+4096));
 assert.equal(Buffer.byteLength(f.backend.sessions[0]!.writes.join('')),65548);
 await c.send({type:'input',ptyId:id,attachEpoch:'1',inputSeq:String(++seq)},Buffer.from('x'));assert.equal((c.frames.at(-1)!.header as {code:string}).code,'input_rate_limited');await f.manager.stopAll();
});
test('trusted local management can stop a locked session without claiming remote grant',async()=>{
 const f=await fixture(),c=await f.connect('a');const id=await c.create();await f.manager.nativeDisconnected();
 const list=await f.manager.localList();assert.equal(list.sessions[0]!.ptyId,id);
 const receipt=await f.manager.localStop(id,'local-confirmed');assert.equal(receipt.confirmed,true);assert.equal((await f.manager.localList()).sessions.length,0);await f.manager.stopAll();
});
test('policy change while create is awaiting backend never releases pre-exec barrier',async()=>{
 const f=await fixture(),c=await f.connect('a');let release:()=>void=()=>{};
 const gate=new Promise<void>(resolve=>{release=resolve;}),original=f.backend.create.bind(f.backend);
 f.backend.create=async(size,events)=>{await gate;return original(size,events);};
 const create=c.send({type:'create',cols:80,rows:24,profileId:'default'});await wait();
 const revoke=f.manager.trustedUpdate({kind:'policy',identity:f.manager.identity,version:2n,stopGeneration:1n,enabled:false,confirmedAt:0});release();await Promise.all([create,revoke]);
 assert.equal(f.backend.sessions.length,1);assert.equal(f.backend.sessions[0]!.activated,false);assert.equal(f.backend.sessions[0]!.stops,1);await f.manager.stopAll();
});
test('async native write acceptance precedes input ACK and duplicate cannot re-inject',async()=>{
 const f=await fixture(),c=await f.connect('a'),id=await c.create();await c.attach(id);let release:()=>void=()=>{},attempts=0;
 const gate=new Promise<void>(resolve=>{release=resolve;});f.backend.sessions[0]!.io.write=async()=>{attempts++;await gate;};
 const command={type:'input',ptyId:id,attachEpoch:'1',inputSeq:'1'},pending=c.send(command,Buffer.from('x'));await wait();assert(!c.frames.some(f=>f.header.type==='inputAccepted'));release();await pending;
 assert(c.frames.some(f=>f.header.type==='inputAccepted'));await c.send(command,Buffer.from('x'));assert.equal(attempts,1);await f.manager.stopAll();
});
test('snapshot checkpoints apply safety stop before sending remaining snapshot/end',async()=>{
 const f=await fixture();const context:AuthenticatedContext={...f.manager.identity,controllerId:'checkpoint',transportId:'checkpoint',scope:'terminal',policyVersion:'1',stopGeneration:'0'};
 const frames:Frame[]=[];let stopping:Promise<StopReceipt>|undefined;
 const handle=await f.manager.connect(context,(bytes,channel)=>{const frame=decodeFrame(bytes,channel);frames.push(frame);if(frame.header.type==='snapshotBegin')stopping=f.manager.localStop(frame.header.ptyId,'during-snapshot');return true;});
 const {accountId:_,controllerId:__,scope:___,...common}=context;
 const send=(fields:Record<string,unknown>)=>handle.receive(encodeFrame({...common,v:1,requestId:'checkpoint',...fields} as FrameHeader),CHANNELS.control);
 await send({type:'create',cols:80,rows:24,profileId:'default'});const created=frames.at(-1)!.header;if(created.type!=='created')throw Error('create failed');
 await send({type:'attach',ptyId:created.ptyId,expectedAttachEpoch:'0'});assert(stopping);assert.equal((await stopping).confirmed,true);assert(!frames.some(frame=>frame.header.type==='snapshotEnd'));await f.manager.stopAll();
});

test('a delayed output batch rechecks lock freshness before forwarding',async()=>{
 const f=await fixture(),c=await f.connect('a');const id=await c.create();await c.attach(id);
 f.backend.sessions[0]!.output(Buffer.from('waiting for flush'));
 await c.send({type:'list'});
 assert(!c.frames.some(frame=>frame.header.type==='output'));
 f.setNow(1001);
 await new Promise(resolve=>setTimeout(resolve,40));
 const suspended=c.frames.findLast(frame=>frame.header.type==='accessSuspended');
 assert(suspended?.header.type==='accessSuspended');
 assert.equal(suspended.header.reason,'lock_state_stale');
 assert(!c.frames.some(frame=>frame.header.type==='output'));
 await f.manager.stopAll();
});

test('natural exit binds its final offset to the last normalized output before ending',async()=>{
 const f=await fixture(),c=await f.connect('a');const id=await c.create();await c.attach(id);
 f.backend.sessions[0]!.output(Buffer.from('final\n'));
 f.backend.sessions[0]!.exit({exitCode:0,signal:null});await wait();
 const output=c.frames.findLast(frame=>frame.header.type==='output');
 const exited=c.frames.findLast(frame=>frame.header.type==='exited');
 assert(output?.header.type==='output');assert(exited?.header.type==='exited');
 assert.equal(exited.header.nextOffset,String(BigInt(output.header.offset)+BigInt(output.payload.length)));
 assert.equal(Buffer.from(output.payload).toString(),'final\n');
 const frameCount = c.frames.length;
 await c.send({type:'outputAck', ptyId:id, attachEpoch:exited.header.attachEpoch, nextOffset:exited.header.nextOffset});
 assert.equal(c.frames.length, frameCount, 'the final acknowledgement must not replace the complete exit picture with an error');
 await c.send({type:'outputAck', ptyId:id, attachEpoch:exited.header.attachEpoch, nextOffset:String(BigInt(exited.header.nextOffset)+1n)});
 assert.equal(c.frames.at(-1)?.header.type, 'error');
 const other = await f.connect('other');
 await other.send({type:'outputAck', ptyId:id, attachEpoch:exited.header.attachEpoch, nextOffset:exited.header.nextOffset});
 assert.equal(other.frames.at(-1)?.header.type, 'error');
 f.setNow(1001);await f.observe();
 await c.send({type:'outputAck', ptyId:id, attachEpoch:exited.header.attachEpoch, nextOffset:exited.header.nextOffset});
 assert.equal((c.frames.at(-1)?.header as {code:string}).code, 'attachment_fenced');
 await f.manager.stopAll();
});

test('natural exit flushes the contiguous pending tail while snapshotApplied is outstanding',async()=>{
 const f=await fixture(),c=await f.connect('a');const id=await c.create();
 await c.send({type:'attach',ptyId:id,expectedAttachEpoch:'0'});
 const snapshot=c.frames.findLast(frame=>frame.header.type==='snapshotBegin');
 assert(snapshot?.header.type==='snapshotBegin');
 f.backend.sessions[0]!.output(Buffer.from('restoring-tail'));await wait();
 assert(!c.frames.some(frame=>frame.header.type==='output'));
 f.backend.sessions[0]!.exit({exitCode:0,signal:null});await wait();
 const output=c.frames.findLast(frame=>frame.header.type==='output');
 const exited=c.frames.findLast(frame=>frame.header.type==='exited');
 assert(output?.header.type==='output');assert(exited?.header.type==='exited');
 assert.equal(Buffer.from(output.payload).toString(),'restoring-tail');
 assert.equal(exited.header.nextOffset,String(BigInt(output.header.offset)+BigInt(output.payload.length)));
 assert(c.frames.indexOf(output)<c.frames.indexOf(exited));
 const frameCount=c.frames.length;
 const snapshotApplied={type:'snapshotApplied',ptyId:id,attachEpoch:exited.header.attachEpoch,snapshotId:snapshot.header.snapshotId,cutOffset:snapshot.header.cutOffset};
 await c.send(snapshotApplied);
 await c.send({type:'outputAck',ptyId:id,attachEpoch:exited.header.attachEpoch,nextOffset:exited.header.nextOffset});
 assert.equal(c.frames.length,frameCount,'finishing the snapshot must not reenable input or reject the final output');
 await c.send({...snapshotApplied,snapshotId:'wrong-snapshot'});
 assert.equal((c.frames.at(-1)?.header as {code:string}).code,'snapshot_mismatch');
 await f.manager.stopAll();
});
test('rollout close blocks new creates while preserving list, reattach and idempotent created result',async()=>{
 const f=await fixture(),c=await f.connect('a');
 const command={type:'create',cols:80,rows:24,profileId:'default'};
 await c.send(command,undefined,'known-create');const created=c.frames.at(-1)!.header;assert(created.type==='created');
 await f.manager.applyPolicyReceipt({version:'1',stopGeneration:'0',enabled:true,newSessionsAllowed:false,confirmedAt:0,pendingStops:[]});
 await c.send(command,undefined,'new-create');assert.equal((c.frames.at(-1)!.header as {code:string}).code,'new_sessions_disabled');
 await c.send(command,undefined,'known-create');assert.equal(c.frames.at(-1)!.header.type,'created');
 await c.send({type:'list'});assert.equal(c.frames.at(-1)!.header.type,'listed');
 const epoch=await c.attach(created.ptyId);await c.send({type:'input',ptyId:created.ptyId,attachEpoch:epoch,inputSeq:'1'},Buffer.from('still live'));
 assert.deepEqual(f.backend.sessions[0]!.writes,['still live']);assert.equal(f.backend.sessions.length,1);assert.equal(f.backend.sessions[0]!.stops,0);
 await f.manager.stopAll();
});
test('rollout closes the pre-exec barrier while backend creation is awaiting',async()=>{
 const f=await fixture(),c=await f.connect('a');const createBackend=f.backend.create.bind(f.backend);
 let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
 f.backend.create=async(...args)=>{const result=await createBackend(...args);entered();await gate;return result;};
 const create=c.send({type:'create',cols:80,rows:24,profileId:'default'});await started;
 const policy=f.manager.applyPolicyReceipt({version:'1',stopGeneration:'0',enabled:true,newSessionsAllowed:false,confirmedAt:0,pendingStops:[]});
 release();await Promise.all([create,policy]);assert.equal(f.backend.sessions[0]!.activated,false);assert.equal(f.backend.sessions[0]!.stops,1);
 await f.manager.stopAll();
});
