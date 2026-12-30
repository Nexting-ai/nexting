import test from 'node:test';import assert from 'node:assert/strict';import {createConnection,type Socket} from 'node:net';import {mkdtemp,chmod} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {listenPrivateIpc} from '../src/ipc.js';
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
function packet(v:unknown){const b=Buffer.from(JSON.stringify(v)),h=Buffer.alloc(4);h.writeUInt32BE(b.length);return Buffer.concat([h,b]);}
async function fixture(verifyPeer:()=>Promise<number>){const dir=await mkdtemp(join(tmpdir(),'nt-ipc-'));let requests=0;const path=join(dir,'s');const server=await listenPrivateIpc({path,nonce:'a'.repeat(64),uid:process.getuid!(),verifyPeer,onRequest:async()=>{requests++;}});return {path,server,requests:()=>requests};}
test('IPC rejects foreign UID before nonce and never invokes privileged handler',async()=>{
 const f=await fixture(async()=>process.getuid!()+1);const s=createConnection(f.path);s.on('error',()=>{});s.write(packet({type:'hello',nonce:'a'.repeat(64)}));s.write(packet({kind:'stopAll'}));await new Promise(r=>s.once('close',r));assert.equal(f.requests(),0);await f.server.close();
});
test('IPC refuses unsafe parent directory and malformed/oversized schema',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'nt-ipc-'));await chmod(dir,0o755);await assert.rejects(listenPrivateIpc({path:join(dir,'s'),nonce:'a'.repeat(64),uid:process.getuid!(),verifyPeer:async()=>process.getuid!(),onRequest:async()=>{}}));
 const f=await fixture(async()=>process.getuid!());
 for(const bytes of [packet({type:'hello',nonce:'a'.repeat(64),role:'trusted'}),packet({type:'hello',nonce:'界'.repeat(64)}),Buffer.from([0xff,0xff,0xff,0xff])]){const s=createConnection(f.path);s.write(bytes);await new Promise(r=>s.once('close',r));}
 assert.equal(f.requests(),0);await f.server.close();
});
test('IPC rejects duplicate escaped keys before privileged dispatch',{timeout:3000},async()=>{
 const f=await fixture(async()=>process.getuid!());const s=createConnection(f.path);s.on('error',()=>{});
 s.resume();s.write(packet({type:'hello',nonce:'a'.repeat(64)}));
 const body=Buffer.from('{"requestId":"r","kind":"identity","k\\u0069nd":"stopAll"}'),prefix=Buffer.alloc(4);prefix.writeUInt32BE(body.length);s.write(Buffer.concat([prefix,body]));
 await new Promise(r=>s.once('close',r));assert.equal(f.requests(),0);await f.server.close();
});
test('IPC dispatches safety updates while a prior manager operation is pending',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'nt-ipc-'));const path=join(dir,'s');let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});const seen:string[]=[];
 const server=await listenPrivateIpc({path,nonce:'a'.repeat(64),uid:process.getuid!(),verifyPeer:async()=>process.getuid!(),onRequest:async(raw)=>{const kind=(raw as {kind:string}).kind;seen.push(kind);if(kind==='snapshot')await gate;}});
 const s=createConnection(path);s.on('error',()=>{});s.write(packet({type:'hello',nonce:'a'.repeat(64)}));s.write(packet({kind:'snapshot'}));s.write(packet({kind:'osObservation'}));s.write(packet({kind:'stopAll'}));
 try {for(let n=0;n<100&&seen.length<3;n++)await delay(5);assert.deepEqual(seen,['snapshot','osObservation','stopAll']);}finally{release();s.destroy();await server.close();}
});
