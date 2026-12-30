import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {TerminalController,type ControllerViewer} from '../src/controller.js';
import {CHANNELS,decodeFrame,encodeFrame,type FrameHeader,type Common,type Channel} from '../src/protocol.js';
type Command<T> = T extends unknown ? Omit<T,keyof Common> : never;
function fixture(restore?:()=>Promise<ControllerViewer>){
 const context={accountId:'account',controllerId:'controller',hostId:'host',transportId:'transport',managerEpoch:'manager',scope:'terminal' as const,policyVersion:'1',stopGeneration:'0'};
 const sent:FrameHeader[]=[];let id=0,enabled=false,disposed=0,writes=0;
 const viewer={write:async()=>{writes++;},setInputEnabled:(v:boolean)=>{enabled=v;},dispose:()=>{disposed++;}};
 const controller=new TerminalController({context,id:()=>`id${++id}`,send:(bytes,channel)=>{sent.push(decodeFrame(bytes,channel).header);return true;},restore:restore??(async()=>viewer),digest:async bytes=>createHash('sha256').update(bytes).digest('hex'),changed:()=>{},challenge:()=>{}});
 const frame=(h:Command<FrameHeader>,payload?:Uint8Array,requestId='host-request')=>encodeFrame({v:1,requestId,hostId:'host',transportId:'transport',managerEpoch:'manager',policyVersion:'1',stopGeneration:'0',...h} as FrameHeader,payload);
 const receive=(h:Command<FrameHeader>,payload?:Uint8Array,channel:Channel=CHANNELS.control,requestId?:string)=>controller.receive(frame(h,payload,requestId),channel);
 const session={ptyId:'pty',name:'Terminal',shell:'/bin/zsh',createdAt:'1',state:'running' as const,occupancy:'detached' as const,attachEpoch:'0'};
 const attached={ptyId:'pty',attachEpoch:'1',snapshotId:'snapshot',cutOffset:'0',historyDropped:'0',cols:80,rows:24};
 const bytes=new TextEncoder().encode('{}');
 const snapshot=async()=>{await receive({type:'snapshotBegin',...attached,totalBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),engine:'6.0.0'},undefined,CHANNELS.output);await receive({type:'snapshotChunk',ptyId:'pty',attachEpoch:'1',snapshotId:'snapshot',chunkOffset:0},bytes,CHANNELS.output);await receive({type:'snapshotEnd',ptyId:'pty',attachEpoch:'1',snapshotId:'snapshot'},undefined,CHANNELS.output);};
 return {controller,sent,receive,session,attached,snapshot,metrics:()=>({enabled,disposed,writes})};
}
test('only successful correlated empty list can auto-create; uncertain create reuses ID',async()=>{
 const f=fixture();f.controller.start();const list=f.sent.at(-1)!;
 await f.receive({type:'listed',sessions:[]},undefined,CHANNELS.control,'unrelated');assert.equal(f.sent.length,1);
 await f.receive({type:'listed',sessions:[]},undefined,CHANNELS.control,list.requestId);const create=f.sent.at(-1)!;assert.equal(create.type,'create');
 f.controller.create();assert.equal(f.sent.at(-1)!.requestId,create.requestId);
 await f.receive({type:'created',ptyId:'pty',name:'Terminal',shell:'/bin/zsh',cols:80,rows:24},undefined,CHANNELS.control,create.requestId);
 const secondList=f.sent.at(-1)!;assert.equal(secondList.type,'list');
 await f.receive({type:'listed',sessions:[f.session]},undefined,CHANNELS.control,secondList.requestId);assert.equal(f.sent.at(-1)!.type,'attach');
});
test('snapshot output overtaking attached is buffered, and ready cannot open before restore',async()=>{
 const f=fixture();f.controller.attach(f.session);await f.snapshot();assert.equal(f.metrics().enabled,false);
 await f.receive({type:'ready',ptyId:'pty',attachEpoch:'1',nextOffset:'0'});
 await f.receive({type:'attached',...f.attached});assert.equal(f.metrics().enabled,true);
 assert.equal(f.sent.filter(h=>h.type==='snapshotApplied').length,1);
 f.controller.input(new Uint8Array([3]));assert.equal(f.sent.at(-1)!.type,'input');
 f.controller.disconnect();assert.throws(()=>f.controller.input(new Uint8Array([3])));assert.equal(f.metrics().enabled,false);
});
test('output offset gap permanently gates input and is never ACKed',async()=>{
 const f=fixture();f.controller.attach(f.session);await f.receive({type:'attached',...f.attached});await f.snapshot();await f.receive({type:'ready',ptyId:'pty',attachEpoch:'1',nextOffset:'0'});
 await assert.rejects(f.receive({type:'output',ptyId:'pty',attachEpoch:'1',offset:'9'},new Uint8Array([65]),CHANNELS.output));
 await new Promise(resolve=>setImmediate(resolve));assert.equal(f.metrics().enabled,false);assert.equal(f.metrics().writes,0);assert.equal(f.sent.filter(h=>h.type==='outputAck').length,0);
});
test('disconnect during async restore disposes unpublished viewer and sends no snapshot ACK',async()=>{
 let release!:(viewer:ControllerViewer)=>void,started!:()=>void;const began=new Promise<void>(r=>{started=r;});
 const pending=new Promise<ControllerViewer>(r=>{release=r;});let disposed=0;
 const f=fixture(async()=>{started();return pending;});f.controller.attach(f.session);await f.receive({type:'attached',...f.attached});
 const finishing=f.snapshot();await began;f.controller.disconnect();release({write:async()=>{},setInputEnabled:()=>{},dispose:()=>{disposed++;}});await finishing;
 assert.equal(disposed,1);assert.equal(f.sent.filter(h=>h.type==='snapshotApplied').length,0);
});
test('host error and access suspension fence future input synchronously',async()=>{
 for(const command of [{type:'error',code:'locked'},{type:'accessSuspended',reason:'locked'}] as const){
  const f=fixture();f.controller.attach(f.session);await f.receive({type:'attached',...f.attached});await f.snapshot();await f.receive({type:'ready',ptyId:'pty',attachEpoch:'1',nextOffset:'0'});
  const work=f.receive(command);assert.throws(()=>f.controller.input(new Uint8Array([65])));await work;
 }
});
test('partial empty page never creates, only complete list is published',async()=>{
 const f=fixture();f.controller.start();const request=f.sent.at(-1)!.requestId;
 await f.receive({type:'listed',sessions:[],nextCursor:'cursor1'},undefined,CHANNELS.control,request);
 assert.equal(f.sent.at(-1)!.type,'list');assert.equal(f.sent.filter(h=>h.type==='create').length,0);
 await f.receive({type:'listed',sessions:[f.session]},undefined,CHANNELS.control,f.sent.at(-1)!.requestId);
 assert.equal(f.controller.current.sessions.length,1);assert.equal(f.sent.filter(h=>h.type==='create').length,0);
});
test('failed or fenced list ignores delayed empty completion',async()=>{
 const f=fixture();f.controller.start();const id=f.sent.at(-1)!.requestId;
 await f.receive({type:'error',code:'locked'},undefined,CHANNELS.control,id);
 await f.receive({type:'listed',sessions:[]},undefined,CHANNELS.control,id);
 assert.equal(f.sent.filter(h=>h.type==='create').length,0);
});

test('duplicate PTY on one list page and cursor loops fail closed without create',async()=>{
 for(const duplicate of [true,false]){
  const f=fixture();f.controller.start();
  if(duplicate)await assert.rejects(f.receive({type:'listed',sessions:[f.session,f.session]},undefined,CHANNELS.control,f.sent.at(-1)!.requestId));
  else {await f.receive({type:'listed',sessions:[],nextCursor:'same'},undefined,CHANNELS.control,f.sent.at(-1)!.requestId);await assert.rejects(f.receive({type:'listed',sessions:[],nextCursor:'same'},undefined,CHANNELS.control,f.sent.at(-1)!.requestId));}
  assert.equal(f.sent.some(h=>h.type==='create'),false);
 }
});
test('resize requests coalesce identical dimensions',async()=>{
 const f=fixture();f.controller.attach(f.session);await f.receive({type:'attached',...f.attached});await f.snapshot();await f.receive({type:'ready',ptyId:'pty',attachEpoch:'1',nextOffset:'0'});
 f.controller.resize(90,30);f.controller.resize(90,30);assert.equal(f.sent.filter(h=>h.type==='resize').length,1);f.controller.resize(91,30);assert.equal(f.sent.filter(h=>h.type==='resize').length,2);
});
test('unacknowledged input is unknown on disconnect and never replayed',async()=>{
 const f=fixture();f.controller.attach(f.session);await f.receive({type:'attached',...f.attached});await f.snapshot();await f.receive({type:'ready',ptyId:'pty',attachEpoch:'1',nextOffset:'0'});
 f.controller.input(new Uint8Array(5000));await f.receive({type:'inputAccepted',ptyId:'pty',attachEpoch:'1',inputSeq:'1'});f.controller.disconnect();assert.equal(f.controller.current.reason,'input_delivery_unknown');assert.equal(f.sent.filter(h=>h.type==='input').length,2);
});
test('failed publication disposes the fresh viewer without ACK',async()=>{
 let disposed=0;const f=fixture(async()=>({write:async()=>{},setInputEnabled:()=>{},dispose:()=>{disposed++;},publish:()=>{throw new Error('publication failed');}}));f.controller.attach(f.session);await f.receive({type:'attached',...f.attached});await assert.rejects(f.snapshot());assert.equal(disposed,1);assert.equal(f.sent.some(h=>h.type==='snapshotApplied'),false);
});

test('shell exit gates input but publishes complete snapshot before finalizing',async()=>{
 let release!:(viewer:ControllerViewer)=>void,started!:()=>void;const began=new Promise<void>(r=>{started=r;});let published=0,disposed=0;
 const f=fixture(async()=>{started();return new Promise<ControllerViewer>(r=>{release=r;});});f.controller.attach(f.session);await f.receive({type:'attached',...f.attached});
 const restoring=f.snapshot();await began;const exiting=f.receive({type:'exited',ptyId:'pty',attachEpoch:'1',exitCode:0,signal:null,nextOffset:'0'});release({write:async()=>{},setInputEnabled:()=>{},dispose:()=>{disposed++;},publish:()=>{published++;}});await restoring;await exiting;assert.equal(published,1);assert.equal(disposed,0);assert.equal(f.controller.current.status,'exited');assert.equal(f.sent.some(h=>h.type==='snapshotApplied'),true);
});
