import test from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {PtyDrainBarrier} from '../src/pty-drain.js';
test('private drain marker is stripped across every split and final output precedes exit',async()=>{
 for(let split=0;split<=82;split++){
  const events:string[]=[];let command:Buffer|undefined;
  const drain=new PtyDrainBarrier(bytes=>events.push(Buffer.from(bytes).toString()),()=>events.push('EXIT'));
  const wait=drain.wait(performance.now()+1000,bytes=>{command=bytes;});assert(command);
  const nonce=command.toString().slice(1,-1),marker=Buffer.from(`__NEXTING_DRAIN_${nonce}__`);assert.equal(marker.length,82);
  drain.accept(Buffer.from('final-output'));
  drain.accept(marker.subarray(0,split));drain.accept(marker.subarray(split));await wait;
  assert.equal(events.join(''),'final-outputEXIT');assert.equal(drain.complete,true);
  await drain.wait(performance.now()+1000,()=>assert.fail('must not request a second marker'));
 }
});
test('deadline is unknown, late marker is still removed, and no timer fabricates EOF',async()=>{
 let command:Buffer|undefined,exit=0;const output:Buffer[]=[];
 const drain=new PtyDrainBarrier(bytes=>output.push(Buffer.from(bytes)),()=>{exit++;});
 const pending=drain.wait(performance.now()+10,bytes=>{command=bytes;});await assert.rejects(pending,/pty_drain_deadline/);assert.equal(exit,0);assert(command);
 const marker=Buffer.from(`__NEXTING_DRAIN_${command.toString().slice(1,-1)}__`);drain.accept(Buffer.concat([Buffer.from('late-tail'),marker]));
 assert.equal(Buffer.concat(output).toString(),'late-tail');assert.equal(exit,1);
 await drain.wait(performance.now()+10,()=>assert.fail('no duplicate request'));
});
