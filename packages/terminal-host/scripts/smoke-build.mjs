// Exercise bundled ESM with ordinary Node, no tsx and no real shell.
import assert from 'node:assert/strict';
import {TerminalSessionManager} from '../dist/index.js';
const manager=new TerminalSessionManager({identity:{accountId:'build',hostId:'host'},osOwner:'owner',osSession:'login',clock:()=>0,backend:{create:async()=>({pid:42,shell:'synthetic',activate:async()=>{},write:()=>{},resize:()=>{},pause:()=>{},resume:()=>{},stop:async()=>({confirmed:true,reason:'synthetic',elapsedMs:0})})}});
await manager.trustedUpdate({kind:'policy',identity:manager.identity,version:1n,stopGeneration:0n,enabled:true,confirmedAt:0});
await manager.trustedUpdate({kind:'osObservation',osOwner:'owner',osSession:'login',available:true,lock:'unlocked',transition:false,revision:1n,observedAt:0});
const context={...manager.identity,controllerId:'controller',transportId:'transport',scope:'terminal',policyVersion:'1',stopGeneration:'0'};
const frames=[];const connection=await manager.connect(context,bytes=>{const b=Buffer.from(bytes);frames.push(JSON.parse(b.subarray(8,8+b.readUInt32BE(4)).toString()));return true;});
const send=command=>{const {accountId:_,controllerId:__,scope:___,...common}=context;const json=Buffer.from(JSON.stringify({...common,v:1,requestId:'build-smoke',...command})),frame=Buffer.alloc(8+json.length);frame.writeUInt32BE(frame.length-4);frame.writeUInt32BE(json.length,4);json.copy(frame,8);return connection.receive(frame,'terminal-control-v1');};
await send({type:'create',profileId:'default',cols:80,rows:24});const created=frames.find(f=>f.type==='created');assert(created);
await send({type:'attach',ptyId:created.ptyId,expectedAttachEpoch:'0'});assert(frames.some(f=>f.type==='snapshotBegin'));assert(frames.some(f=>f.type==='snapshotEnd'));
assert((await manager.stopAll()).every(r=>r.confirmed));console.log('bundled Node manager + headless snapshot PASS');
