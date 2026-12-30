import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {join} from 'node:path';
import {timingSafeEqual} from 'node:crypto';
import {monotonicTimeMs} from '../../src/monotonic-clock.js';
import {parseIpcJson} from '../../src/strict-json.js';
export interface WindowsIpcOptions {
 path:string;nonce:string;nativeDirectory:string;
 onRequest(request:unknown,send:(response:unknown)=>boolean,disconnect:()=>void,receivedAt:number):Promise<void>;
 onDisconnect?():void;
}
/** Native FIRST_PIPE_INSTANCE + protected current-SID DACL verifies actual
 * accepted pipe peer token SID/session. A broker exit detaches, never stops Jobs. */
export async function listenWindowsPrivateIpc(options:WindowsIpcOptions){
 if(process.platform!=='win32')throw Error('windows_required');
 if(!/^[a-f0-9]{64}$/.test(options.nonce)||!/^\\\\\.\\pipe\\nexting-terminal-[a-zA-Z0-9-]{1,160}$/.test(options.path))throw Error('invalid_bootstrap');
 let shuttingDown=false,current:ChildProcessWithoutNullStreams|undefined;let restart:ReturnType<typeof setTimeout>|undefined;
 const begin=()=>new Promise<void>((readyResolve,readyReject)=>{
  const child=spawn(join(options.nativeDirectory,'terminal-conpty.exe'),[],{stdio:['pipe','pipe','pipe'],windowsHide:true});current=child;child.stderr.resume();
  let listening=false,authenticated=false,closed=false,buffer=Buffer.alloc(0),pending=0;const work=new Set<Promise<void>>();
  const stop=()=>{if(closed)return;closed=true;readyReject(Error('native_ipc_closed'));child.stdin.destroy();child.kill();};
  const send=(value:unknown)=>{if(closed||shuttingDown||current!==child||child.stdin.writableLength>32*1048576)return false;const data=Buffer.from(JSON.stringify(value));if(data.length>1048576||child.stdin.writableLength+data.length+4>32*1048576)return false;const prefix=Buffer.alloc(4);prefix.writeUInt32BE(data.length);child.stdin.write(Buffer.concat([prefix,data]));return true;};
  const bootTimeout=setTimeout(stop,10000);let authTimeout:ReturnType<typeof setTimeout>|undefined;
  child.once('error',stop);child.stdin.on('error',stop);
  child.once('exit',()=>{
   clearTimeout(bootTimeout);clearTimeout(authTimeout);closed=true;readyReject(Error('native_ipc_closed'));
   if(authenticated)options.onDisconnect?.();
   // A successfully opened listener may serve subsequent supervisor connections.
   // Failed bootstrap is never spun in an unbounded respawn loop.
   if(listening&&!shuttingDown)void Promise.allSettled([...work]).finally(()=>{if(!shuttingDown)restart=setTimeout(()=>{void begin().catch(()=>{});},100);});
  });
  child.stdout.on('data',(data:Buffer)=>{try{
   if(buffer.length+data.length>1048580)throw Error('ipc_overflow');buffer=Buffer.concat([buffer,data]);
   if(!listening){const end=buffer.indexOf(10);if(end<0){if(buffer.length>4096)throw Error('ipc_boot');return;}const info:unknown=JSON.parse(buffer.subarray(0,end).toString('utf8'));buffer=buffer.subarray(end+1);
    if(!info||typeof info!=='object'||!('type'in info)||info.type!=='listening'||!('sid'in info)||typeof info.sid!=='string'||!/^S-1-\d+(?:-\d+)+$/.test(info.sid))throw Error('ipc_boot');listening=true;clearTimeout(bootTimeout);readyResolve();
   }
   if(buffer.length&&!authenticated&&!authTimeout)authTimeout=setTimeout(stop,2000);
   while(buffer.length>=4){const length=buffer.readUInt32BE(0);if(length<2||length>1048576)throw Error('ipc_length');if(buffer.length<length+4)return;const message:unknown=parseIpcJson(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(4,length+4)));buffer=buffer.subarray(length+4);
    if(!authenticated){if(!message||typeof message!=='object'||Array.isArray(message)||Object.keys(message).sort().join(',')!=='nonce,type'||!('type'in message)||message.type!=='hello'||!('nonce'in message)||typeof message.nonce!=='string'||message.nonce.length!==64||!timingSafeEqual(Buffer.from(message.nonce),Buffer.from(options.nonce)))throw Error('ipc_auth');authenticated=true;clearTimeout(authTimeout);send({type:'ready'});continue;}
    if(++pending>128)throw Error('ipc_pending');const receivedAt=monotonicTimeMs();const task=options.onRequest(message,send,stop,receivedAt).catch(stop).finally(()=>{pending--;work.delete(task);});work.add(task);
   }
  }catch{stop();}});
  child.stdin.write(JSON.stringify({mode:'ipc',path:options.path,nonce:options.nonce,parentPid:process.pid})+'\n');
 });
 await begin();
 return {close:async()=>{shuttingDown=true;clearTimeout(restart);const child=current;if(!child)return;child.stdin.destroy();child.kill();await new Promise<void>(resolve=>{if(child.exitCode!==null||child.signalCode!==null)resolve();else child.once('exit',()=>resolve());});}};
}
