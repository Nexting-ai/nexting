import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {TerminalController, type ControllerState} from '../src/controller.js';
import {CHANNELS, LIMITS, decodeFrame, encodeFrame, type Channel, type Common, type FrameHeader} from '../src/protocol.js';

type Command<T> = T extends unknown ? Omit<T,keyof Common> : never;
function deferred() {
  let resolve!:()=>void;
  const promise=new Promise<void>(r=>{resolve=r;});
  return {promise,resolve};
}
function fixture(options:{write?:()=>Promise<void>;restore?:()=>Promise<void>;digest?:()=>Promise<void>;cutOffset?:string;send?:()=>boolean}={}) {
  const context={accountId:'account',controllerId:'controller',hostId:'host',transportId:'transport',managerEpoch:'manager',scope:'terminal' as const,policyVersion:'1',stopGeneration:'0'};
  const attachment={ptyId:'pty',attachEpoch:'1'};
  const attached={...attachment,snapshotId:'snapshot',cutOffset:options.cutOffset??'0',historyDropped:'0',cols:80,rows:24};
  const sent:FrameHeader[]=[],states:ControllerState[]=[],writes:string[]=[];
  let enabled=false,published=0,disposed=0,id=0,restoreInput:((bytes:Uint8Array)=>void)|undefined;
  const viewer={write:async(bytes:Uint8Array)=>{await options.write?.();writes.push(new TextDecoder().decode(bytes));},setInputEnabled:(value:boolean)=>{enabled=value;},publish:()=>{published++;},dispose:()=>{disposed++;}};
  const controller=new TerminalController({context,id:()=>`id${++id}`,changed:state=>{states.push(state);},challenge:()=>{},send:(bytes,channel)=>{sent.push(decodeFrame(bytes,channel).header);return options.send?.()??true;},digest:async bytes=>{await options.digest?.();return createHash('sha256').update(bytes).digest('hex');},restore:async(_json,input)=>{restoreInput=input;await options.restore?.();return viewer;}});
  const receive=(command:Command<FrameHeader>,payload?:Uint8Array,channel:Channel=CHANNELS.control)=>controller.receive(encodeFrame({v:1,requestId:`host${++id}`,hostId:'host',transportId:'transport',managerEpoch:'manager',policyVersion:'1',stopGeneration:'0',...command} as FrameHeader,payload),channel);
  const session={ptyId:'pty',name:'Terminal',shell:'/bin/zsh',createdAt:'1',state:'running' as const,occupancy:'detached' as const,attachEpoch:'0'};
  const requestAttach=()=>controller.attach(session);
  const attach=()=>receive({type:'attached',...attached});
  const output=(offset:string,text:string)=>receive({type:'output',...attachment,offset},new TextEncoder().encode(text),CHANNELS.output);
  const exit=(nextOffset:string)=>receive({type:'exited',...attachment,nextOffset,exitCode:0,signal:null});
  const ready=(nextOffset=attached.cutOffset)=>receive({type:'ready',...attachment,nextOffset});
  const snapshot=async()=>{
    const bytes=new TextEncoder().encode('{}');
    await receive({type:'snapshotBegin',...attached,totalBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),engine:'6.0.0'},undefined,CHANNELS.output);
    await receive({type:'snapshotChunk',...attachment,snapshotId:'snapshot',chunkOffset:0},bytes,CHANNELS.output);
    await receive({type:'snapshotEnd',...attachment,snapshotId:'snapshot'},undefined,CHANNELS.output);
  };
  const start=async()=>{requestAttach();await attach();await snapshot();await ready();};
  return {controller,receive,requestAttach,attach,output,exit,ready,snapshot,start,sent,states,writes,metrics:()=>({enabled,published,disposed}),oldInput:()=>restoreInput?.(new Uint8Array([65]))};
}
function permutations<T>(values:T[]):T[][] {return values.length?values.flatMap((value,index)=>permutations(values.filter((_,i)=>i!==index)).map(rest=>[value,...rest])):[[]];}

for(const order of permutations(['ready','A','B','exit']).filter(order=>order.indexOf('A')<order.indexOf('B'))){
  test(`exit/output channel ordering ${order.join(' -> ')}`,async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const f=fixture();f.requestAttach();await f.attach();await f.snapshot();let exitStateIndex=-1;
    for(const event of order){
      if(event==='exit'){
        const pending=f.exit('2');exitStateIndex=f.states.length-1;
        assert.equal(f.metrics().enabled,false);assert.throws(()=>f.controller.input(new Uint8Array([65])),/input_gate_closed/);
        const resizeCount=f.sent.filter(h=>h.type==='resize').length;f.controller.resize(90,30);assert.equal(f.sent.filter(h=>h.type==='resize').length,resizeCount);
        await pending;
      } else if(event==='ready')await f.ready();else await f.output(event==='A'?'0':'1',event);
    }
    assert.equal(f.controller.current.status,'exited');assert.equal(f.controller.current.reason,null);
    assert.deepEqual(f.writes,['A','B']);assert.deepEqual(f.sent.flatMap(h=>h.type==='outputAck'?[h.nextOffset]:[]),['2']);
    assert.equal(f.states.slice(exitStateIndex).some(state=>state.status==='ready'),false);
    assert.equal(f.metrics().enabled,false);assert.equal(f.metrics().published,1);assert.equal(f.metrics().disposed,0);
    assert.equal(f.sent.some(h=>h.type==='create'),false);assert.throws(f.oldInput,/input_gate_closed/);f.controller.dispose();
  });
}

test('small terminal writes share a cumulative acknowledgement without refreshing the ready state', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  await f.start();
  const readyStates = f.states.length;
  await f.output('0', 'one');
  t.mock.timers.tick(10);
  await f.output('3', 'two');
  assert.equal(f.sent.filter(header => header.type === 'outputAck').length, 0);
  assert.equal(f.states.length, readyStates);
  t.mock.timers.tick(6);
  assert.deepEqual(f.sent.flatMap(header => header.type === 'outputAck' ? [header.nextOffset] : []), ['6']);
  assert.equal(f.metrics().enabled, true);
  f.controller.dispose();
});

test('large applied output is acknowledged before the coalescing timer runs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  await f.start();
  const text = 'x'.repeat(8192);
  for (let written = 0; written < 65536; written += text.length) {
    await f.output(String(written), text);
  }
  assert.deepEqual(f.sent.flatMap(header => header.type === 'outputAck' ? [header.nextOffset] : []), ['65536']);
  t.mock.timers.runAll();
  assert.equal(f.sent.filter(header => header.type === 'outputAck').length, 1);
  f.controller.dispose();
});

for (const end of ['detach', 'lock'] as const) {
  test(`pending output acknowledgement is discarded on ${end}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture();
    await f.start();
    await f.output('0', 'text');
    if (end === 'detach') f.controller.detach();
    else await f.receive({ type: 'accessSuspended', reason: 'locked' });
    t.mock.timers.runAll();
    assert.equal(f.sent.some(header => header.type === 'outputAck'), false);
    assert.equal(f.metrics().enabled, false);
    f.controller.dispose();
  });
}

test('exit can precede snapshot restoration and ready without losing tail output',async()=>{
  const f=fixture();f.requestAttach();await f.attach();await f.exit('3');await f.ready();
  assert.equal(f.controller.current.reason,'final_output_pending');await f.snapshot();
  assert.equal(f.controller.current.reason,'final_output_pending');assert.equal(f.metrics().enabled,false);
  await f.output('0','end');assert.equal(f.controller.current.status,'exited');assert.deepEqual(f.writes,['end']);f.controller.dispose();
});

test('buffered snapshot and tail overtaking attached still finish at exit boundary',async()=>{
  const f=fixture();f.requestAttach();await f.snapshot();await f.output('0','end');await f.exit('3');await f.ready();await f.attach();
  assert.equal(f.controller.current.status,'exited');assert.deepEqual(f.writes,['end']);assert.equal(f.metrics().published,1);f.controller.dispose();
});

test('exit during parser write waits for callback before final output ACK',async()=>{
  const began=deferred(),release=deferred(),f=fixture({write:async()=>{began.resolve();await release.promise;}});await f.start();
  const output=f.output('0','end');await began.promise;const exit=f.exit('3');
  assert.equal(f.metrics().enabled,false);assert.equal(f.controller.current.reason,'final_output_pending');assert.equal(f.sent.some(h=>h.type==='outputAck'),false);
  release.resolve();await output;await exit;assert.equal(f.controller.current.status,'exited');assert.equal(f.sent.filter(h=>h.type==='outputAck').length,1);f.controller.dispose();
});

test('exit during restore publishes verified snapshot with input closed and waits for delta',async()=>{
  const began=deferred(),release=deferred(),f=fixture({restore:async()=>{began.resolve();await release.promise;}});f.requestAttach();await f.attach();
  const restoring=f.snapshot();await began.promise;const exit=f.exit('3');assert.throws(f.oldInput,/input_gate_closed/);
  release.resolve();await restoring;await exit;assert.equal(f.metrics().published,1);assert.equal(f.metrics().enabled,false);assert.equal(f.controller.current.reason,'final_output_pending');
  await f.output('0','end');assert.equal(f.controller.current.status,'exited');f.controller.dispose();
});

for(const failure of ['behind','budget','gap','overrun','conflicting-exit','ready-past-exit'] as const){
  test(`inconsistent final output is explicit and read-only: ${failure}`,async()=>{
    const f=fixture();await f.start();
    if(failure==='behind'){await f.output('0','abc');await assert.rejects(f.exit('2'),/final_output_unconfirmed/);}
    else if(failure==='budget')await assert.rejects(f.exit(String(LIMITS.backlog+1)),/final_output_unconfirmed/);
    else {
      await f.exit('3');
      if(failure==='gap')await assert.rejects(f.output('1','a'),/output_gap/);
      if(failure==='overrun')await assert.rejects(f.output('0','abcd'),/final_output_unconfirmed/);
      if(failure==='conflicting-exit')await assert.rejects(f.exit('4'),/final_output_unconfirmed/);
      if(failure==='ready-past-exit')await assert.rejects(f.ready('4'),/final_output_unconfirmed/);
    }
    assert.equal(f.controller.current.status,'failed');assert.equal(f.controller.current.reason,'final_output_unconfirmed');assert.equal(f.metrics().enabled,false);
    await f.ready();await f.exit('3');assert.equal(f.controller.current.reason,'final_output_unconfirmed');
    if(failure!=='behind'){assert.deepEqual(f.writes,[]);assert.equal(f.sent.some(h=>h.type==='outputAck'),false);}f.controller.dispose();
  });
}

test('exit boundary inside an already in-flight write is unconfirmed and not ACKed',async()=>{
  const began=deferred(),release=deferred(),f=fixture({write:async()=>{began.resolve();await release.promise;}});await f.start();
  const writing=f.output('0','abc');await began.promise;const exit=f.exit('2');release.resolve();await assert.rejects(writing,/final_output_unconfirmed/);await exit;
  assert.equal(f.controller.current.reason,'final_output_unconfirmed');assert.equal(f.sent.some(h=>h.type==='outputAck'),false);f.controller.dispose();
});

test('final exit timeout is bounded and duplicate exit does not extend it',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture();await f.start();await f.exit('3');t.mock.timers.tick(4999);await f.exit('3');assert.equal(f.controller.current.reason,'final_output_pending');
  t.mock.timers.tick(1);assert.equal(f.controller.current.reason,'final_output_unconfirmed');assert.equal(f.metrics().enabled,false);
  await f.output('0','end');await f.ready();assert.deepEqual(f.writes,[]);assert.equal(f.controller.current.reason,'final_output_unconfirmed');f.controller.dispose();
});

test('timeout during unpublished restore discards it and sends no snapshot ACK',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const began=deferred(),release=deferred(),f=fixture({restore:async()=>{began.resolve();await release.promise;}});f.requestAttach();await f.attach();
  const restoring=f.snapshot();await began.promise;const exit=f.exit('0');t.mock.timers.tick(5000);release.resolve();await restoring;await exit;
  assert.equal(f.controller.current.reason,'final_output_unconfirmed');assert.equal(f.metrics().published,0);assert.equal(f.metrics().disposed,1);assert.equal(f.sent.some(h=>h.type==='snapshotApplied'),false);f.controller.dispose();
});

for(const action of ['disconnect','dispose','new-attachment'] as const){
  test(`pending exit timer and old restore cannot resurrect after ${action}`,async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const began=deferred(),release=deferred(),f=fixture({restore:async()=>{began.resolve();await release.promise;}});f.requestAttach();await f.attach();
    const restoring=f.snapshot();await began.promise;const exit=f.exit('3');
    if(action==='disconnect')f.controller.disconnect();else if(action==='dispose')f.controller.dispose();else f.requestAttach();
    const state=f.controller.current;release.resolve();await restoring;await exit;t.mock.timers.tick(5000);
    assert.deepEqual(f.controller.current,state);assert.equal(f.metrics().published,0);assert.equal(f.metrics().disposed,1);assert.equal(f.sent.some(h=>h.type==='snapshotApplied'),false);f.controller.dispose();
  });
}

test('host incomplete-output error then exited/ready never becomes complete',async()=>{
  const f=fixture();await f.start();await f.receive({type:'error',code:'final_output_unconfirmed'});await f.exit('3');await f.ready();await f.output('0','end');
  await f.receive({type:'stopStatus',ptyId:'pty',stopId:'stop',status:'terminated'});assert.equal(f.controller.current.status,'failed');assert.equal(f.controller.current.reason,'final_output_unconfirmed');assert.equal(f.metrics().enabled,false);assert.deepEqual(f.writes,[]);f.controller.dispose();
});

test('late output past a completed exit is explicit incomplete, never painted or ACKed',async()=>{
  const f=fixture();await f.start();await f.exit('0');await f.ready();assert.equal(f.controller.current.status,'exited');
  await assert.rejects(f.output('0','extra'),/final_output_unconfirmed/);assert.deepEqual(f.writes,[]);assert.equal(f.controller.current.reason,'final_output_unconfirmed');f.controller.dispose();
});

test('queued early output beyond snapshot-only exit is not silently dropped as complete',async()=>{
  const f=fixture();f.requestAttach();await f.snapshot();await f.output('0','extra');await f.exit('0');
  await assert.rejects(f.attach(),/final_output_unconfirmed/);assert.equal(f.controller.current.reason,'final_output_unconfirmed');assert.deepEqual(f.writes,[]);f.controller.dispose();
});

test('final offset above Number precision remains exact',async()=>{
 const f=fixture({cutOffset:'9007199254740993'});await f.start();await f.exit('9007199254740996');await f.output('9007199254740993','end');
 assert.equal(f.controller.current.status,'exited');assert.equal(f.sent.some(h=>h.type==='outputAck'&&h.nextOffset==='9007199254740996'),true);f.controller.dispose();
});

test('completed exit cancels its deadline and duplicate receipt stays read-only',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});const f=fixture();await f.start();await f.exit('0');await f.exit('0');t.mock.timers.tick(5000);assert.equal(f.controller.current.status,'exited');assert.equal(f.metrics().enabled,false);f.controller.dispose();
});

test('old restore rejection after a new attachment does not fail the new generation',async()=>{
 const began=deferred(),release=deferred(),f=fixture({restore:async()=>{began.resolve();await release.promise;throw new Error('old restore failed');}});f.requestAttach();await f.attach();
 const restoring=f.snapshot();await began.promise;const exit=f.exit('3');f.requestAttach();const state=f.controller.current;release.resolve();await assert.rejects(restoring,/old restore failed/);await exit;
 assert.deepEqual(f.controller.current,state);assert.equal(f.metrics().published,0);f.controller.dispose();
});

test('host final-output error during restore blocks later publication and exit',async()=>{
 const began=deferred(),release=deferred(),f=fixture({restore:async()=>{began.resolve();await release.promise;}});f.requestAttach();await f.attach();
 const restoring=f.snapshot();await began.promise;const error=f.receive({type:'error',code:'final_output_unconfirmed'});const exit=f.exit('0');release.resolve();await restoring;await error;await exit;await f.ready();
 assert.equal(f.controller.current.reason,'final_output_unconfirmed');assert.equal(f.metrics().published,0);assert.equal(f.metrics().disposed,1);assert.equal(f.sent.some(h=>h.type==='snapshotApplied'),false);f.controller.dispose();
});

test('a different PTY exit does not close the current input gate',async()=>{
 const f=fixture();await f.start();await f.receive({type:'exited',ptyId:'other',attachEpoch:'1',nextOffset:'0',exitCode:0,signal:null});
 assert.equal(f.controller.current.status,'ready');assert.equal(f.metrics().enabled,true);f.controller.dispose();
});

test('failed final output ACK cannot claim the final picture was confirmed',async()=>{
 let fail=false;const f=fixture({send:()=>!fail});await f.start();await f.exit('3');fail=true;
 await assert.rejects(f.output('0','end'),/delivery_unknown/);assert.equal(f.controller.current.status,'disconnected');assert.equal(f.controller.current.reason,'final_output_unconfirmed');assert.equal(f.metrics().enabled,false);f.controller.dispose();
});
