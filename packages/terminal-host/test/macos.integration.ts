import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,lstat,rm} from 'node:fs/promises';import {join,resolve} from 'node:path';import {tmpdir} from 'node:os';import {performance} from 'node:perf_hooks';import {createConnection} from 'node:net';
import {MacBackend,childEnvironment} from '../src/macos.js';import {NativeIdentityHelper,incarnation} from '../src/process-identity.js';import {listenPrivateIpc,macPeerUid} from '../src/ipc.js';import type {Exit} from '../src/backend.js';
import {verifyNativeWire} from './native-wire-fixture.js';
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function until(fn:()=>boolean,ms=3000){const end=performance.now()+ms;while(performance.now()<end){if(fn())return;await delay(20);}throw Error('deadline');}
const native=resolve('native/macos/bin');
const helper=new NativeIdentityHelper(join(native,'proc-session'));
test('real macOS pre-exec barrier, shell exec, descendants, isolation and stable cleanup',{skip:process.platform!=='darwin',timeout:20000},async()=>{
 const directory=await mkdtemp(join(tmpdir(),'nth-test-'));await mkdir(join(directory,'home'),{mode:0o700});const home=join(directory,'home');let output='',atExit='',sentinelOutput='',exit:Exit|undefined;
 const backend=new MacBackend({nativeDirectory:native,isolatedTest:{home,shell:'/bin/bash'}});
 const session=await backend.create({cols:80,rows:24},{output:b=>{output+=Buffer.from(b).toString();},exit:value=>{exit=value;atExit=output;}});
 const sentinel=await backend.create({cols:80,rows:24},{output:b=>{sentinelOutput+=Buffer.from(b).toString();},exit:()=>{}});
 try{
  const before=await helper.scan(session.pid,performance.now()+1000);assert.equal(before.complete,true);assert.equal(before.members.length,1);
  const sentinelBefore=await helper.inspect(sentinel.pid,performance.now()+1000);assert(!('error'in sentinelBefore));
  await delay(120);assert.equal(output,''); // no shell/profile before approval
  await session.activate();await sentinel.activate();await until(()=>output.includes('TEST>'));
  const marker=join(home,'synthetic-child.sh');await writeFile(marker,"#!/bin/bash\ntrap '' TERM HUP\necho CHILD_READY\nwhile :; do /bin/sleep 1; done\n",{mode:0o700});
  session.write(Buffer.from(`/bin/bash '${marker}' &\r`));await until(()=>output.includes('CHILD_READY'));
  const live=await helper.scan(session.pid,performance.now()+1000);assert(live.members.length>=3);assert(live.members.every(p=>p.uid===process.getuid!()));
  // Shell exit starts automatic descendant cleanup. The anchor may already be
  // gone when the drained exit reaches us; prove the final bytes and stable
  // cleanup receipt instead of requiring that dead process to remain alive.
  session.write(Buffer.from("printf '\\nFINAL_OUTPUT_COMPLETE\\n'; disown -h %1; exit\r"));await until(()=>exit!==undefined);
  assert.equal(exit!.exitCode,0);assert.notEqual(exit!.outputComplete,false);
  assert(atExit.includes('\r\nFINAL_OUTPUT_COMPLETE\r\n'),'final bytes must arrive before exit');
  assert(!atExit.includes('__NEXTING_DRAIN_'),'private drain marker leaked');
  const after=await helper.inspect(session.pid,performance.now()+1000);
  const stopped=await session.stop();assert.equal(stopped.confirmed,true,stopped.reason);assert.equal(stopped.reason,'observed_stable_empty');
  const empty=await helper.scan(session.pid,performance.now()+1000);assert.equal(empty.complete,true);assert.equal(empty.members.length,0);
  const other=await helper.inspect(sentinel.pid,performance.now()+1000);assert(!('error'in other));
  assert.equal(incarnation(other),incarnation(sentinelBefore));assert.equal(other.sid,sentinelBefore.sid);
  sentinel.write(Buffer.from("printf '\\nSENTINEL_STILL_RESPONDS\\n'\r"));await until(()=>sentinelOutput.includes('\r\nSENTINEL_STILL_RESPONDS\r\n'));
  assert(!Object.keys(childEnvironment(home,'/bin/bash')).some(k=>/TOKEN|KEY|SECRET|NODE_OPTIONS/.test(k)));
  const evidence={sessionPid:session.pid,sentinelPid:sentinel.pid,before,live,after,exit,finalOutputConfirmed:true,stopped,empty,other,sentinelResponded:true};
  await writeFile(join(directory,'evidence.json'),JSON.stringify(evidence,null,2));console.log('lifecycle_evidence',JSON.stringify(evidence));
 }catch(error){console.error('real_lifecycle_failure',error);throw error;}finally{const a=await session.stop(),b=await sentinel.stop();console.log('owned_cleanup',JSON.stringify({pid:session.pid,a,sentinel:sentinel.pid,b}));assert.equal(a.confirmed,true,a.reason);assert.equal(b.confirmed,true,b.reason);}
});
test('real getpeereid, private modes, nonce/schema denial and boot IPC',{skip:process.platform!=='darwin',timeout:10000},async()=>{
 const directory=await mkdtemp(join(tmpdir(),'nti-test-'));const path=join(directory,'s'),nonce='a'.repeat(64);let calls=0;
 const server=await listenPrivateIpc({path,nonce,uid:process.getuid!(),verifyPeer:s=>macPeerUid(join(native,'proc-session'),s),onRequest:async(_request,send)=>{calls++;send({ok:true});}});
 const send=(socket:ReturnType<typeof createConnection>,v:unknown)=>{const bytes=Buffer.from(JSON.stringify(v)),h=Buffer.alloc(4);h.writeUInt32BE(bytes.length);socket.write(Buffer.concat([h,bytes]));};
 try{
  assert.equal((await lstat(path)).mode&0o777,0o600);
  const wrong=createConnection(path);send(wrong,{type:'hello',nonce:'b'.repeat(64)});await new Promise(r=>wrong.once('close',r));assert.equal(calls,0);
  const good=createConnection(path);let received=Buffer.alloc(0);good.on('data',(b:Buffer)=>{received=Buffer.concat([received,b]);});send(good,{type:'hello',nonce});await until(()=>received.includes(Buffer.from('ready')));send(good,{kind:'identity'});await until(()=>calls===1);good.destroy();
 }finally{await server.close();}
});
test('real manager wire snapshot, reconnect, resize, sustained output and final drain (synthetic policy clock)',{skip:process.platform!=='darwin',timeout:30000},async()=>{
 const home=await mkdtemp(join(tmpdir(),'nt-manager-test-'));
 try {
  await verifyNativeWire(new MacBackend({nativeDirectory:native,isolatedTest:{home,shell:'/bin/bash'}}));
 } finally {
  await rm(home,{recursive:true,force:true});
 }
});
