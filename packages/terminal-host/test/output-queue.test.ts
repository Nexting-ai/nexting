import test from 'node:test';
import assert from 'node:assert/strict';
import {TerminalHostOutputQueue} from '../../desktop/src/lib/terminal-host-transport-output.js';
import {CHANNELS} from '@nexting/remote-terminal';
const wait=()=>new Promise<void>(resolve=>setImmediate(resolve));
test('Windows IPC pipelines full snapshot in exact channel order with bounded concurrency',async()=>{
 const emitted:number[]=[];let pending=0,maxPending=0,failed=false;
 const queue=new TerminalHostOutputQueue(async(channel,bytes)=>{assert.equal(channel,CHANNELS.output);emitted.push(new DataView(bytes.buffer).getUint32(0));pending++;maxPending=Math.max(maxPending,pending);await wait();pending--;},()=>{failed=true;});
 for(let n=0;n<1152;n++){const bytes=new Uint8Array(8192);new DataView(bytes.buffer).setUint32(0,n);queue.enqueue(CHANNELS.output,bytes);}
 for(let n=0;n<2000&&emitted.length<1152;n++)await wait();
 assert.equal(failed,false);assert.deepEqual(emitted,Array.from({length:1152},(_,n)=>n));assert.equal(maxPending,16);queue.close();
});
test('safety control bypasses blocked output and discards only unsent output',async()=>{
 let unblock!:()=>void;const held=new Promise<void>(resolve=>{unblock=resolve;});let output=0,control=0,failed=false;
 const queue=new TerminalHostOutputQueue(async(channel)=>{if(channel===CHANNELS.output){output++;await held;}else control++;},()=>{failed=true;});
 for(let n=0;n<1152;n++)queue.enqueue(CHANNELS.output,new Uint8Array(8192));await wait();assert.equal(output,16);
 queue.discardOutput();queue.enqueue(CHANNELS.control,new Uint8Array(32));await wait();assert.equal(control,1);assert.equal(output,16);unblock();await wait();assert.equal(output,16);assert.equal(failed,false);queue.close();
});
