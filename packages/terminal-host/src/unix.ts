import {createServer,type Socket} from 'node:net';
import {mkdtemp,chmod,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import type * as Pty from 'node-pty';
import type {BackendSession,Size,Exit} from './backend.js';
import {OwnedProcessSession,type IdentityHelper} from './process-identity.js';
import {PtyDrainBarrier} from './pty-drain.js';

export function unprivilegedUid():number {
 const uid=process.getuid?.();
 if(!uid||uid!==process.geteuid?.()||process.getgid?.()!==process.getegid?.())throw Error('unsupported_elevated_host');
 return uid;
}

interface UnixSessionOptions {
 uid:number;
 pty:typeof Pty;
 native:string;
 helper:IdentityHelper;
 shell:string;
 home:string;
 env:Record<string,string>;
 isolatedTest:boolean;
 verifyPeer?(socket:Socket,pid:number|undefined):Promise<boolean>;
}

export async function createUnixSession(options:UnixSessionOptions,size:Size,events:{output(bytes:Uint8Array):void;exit(exit:Exit):void}):Promise<BackendSession>{
 const {uid,pty,native,helper,shell,home,env,isolatedTest,verifyPeer}=options;
  const directory=await mkdtemp(join(tmpdir(),'nt-'));await chmod(directory,0o700);
  const socketPath=join(directory,'s');
  let shellResult:Exit|undefined,exitReported=false;
  const reportExit=()=>{if(shellResult&&drain.complete&&!exitReported){exitReported=true;events.exit(shellResult);}};
  const drain=new PtyDrainBarrier(events.output,reportExit);
  let peer:Socket|undefined,proc:Pty.IPty|undefined,owned:OwnedProcessSession|undefined;
  let resolvePeer:((p:Socket)=>void)|undefined,rejectPeer:((e:Error)=>void)|undefined;
  const connected=new Promise<Socket>((resolve,reject)=>{resolvePeer=resolve;rejectPeer=reject;});
  void connected.catch(()=>{});
  let activated=false;
  const server=createServer(socket=>{
   if(peer){socket.destroy();return;}peer=socket;
   if(verifyPeer)socket.pause();
   let buffer='';
   socket.on('data',(data:Buffer)=>{
    buffer+=data.toString('ascii');if(buffer.length>128){socket.destroy();rejectPeer?.(Error('startup_schema'));return;}
    let newline:number;
    while((newline=buffer.indexOf('\n'))>=0){
     const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);
     if(/^\d+$/.test(line)&&Number(line)===proc?.pid)resolvePeer?.(socket);
     else if(/^X -?\d+ \d+$/.test(line)&&!shellResult){
      const [,code,signal]=line.split(' ');shellResult={exitCode:Number(code)<0?null:Number(code),signal:Number(signal)?String(signal):null};
      // Start cleanup here, NOT from events.exit: the latter must wait for
      // same-PTY drain, which itself precedes stopping the identity anchor.
      void owned?.stop();reportExit();
     }else {socket.destroy();drain.unavailable();rejectPeer?.(Error('startup_identity'));return;}
    }
   });
   socket.on('error',()=>{drain.unavailable();rejectPeer?.(Error('startup_socket'));});
   socket.on('close',()=>{drain.unavailable();rejectPeer?.(Error('startup_socket_closed'));});
   if(verifyPeer)void verifyPeer(socket,proc?.pid).then(verified=>{
    if(verified)socket.resume();
    else{socket.destroy();rejectPeer?.(Error('startup_peer')); }
   }).catch(()=>{socket.destroy();rejectPeer?.(Error('startup_peer'));});
  });
  let cleaned:Promise<void>|undefined;
  const cleanup=()=>cleaned??=(async()=>{peer?.destroy();server.close();await rm(directory,{recursive:true,force:true});})();
  const timer=setTimeout(()=>rejectPeer?.(Error('startup_deadline')),3000);
  try {
   await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(socketPath,resolve);});await chmod(socketPath,0o600);
   proc=pty.spawn(join(native,'launch-barrier'),[socketPath,shell,home,isolatedTest?'isolated-test':'login'],{cols:size.cols,rows:size.rows,cwd:home,env,encoding:null,name:'xterm-256color'});
   proc.onData(data=>drain.accept(Buffer.isBuffer(data)?data:Buffer.from(data,'utf8')));
   proc.onExit(exit=>{drain.unavailable();if(!exitReported){exitReported=true;events.exit({...shellResult??{exitCode:exit.exitCode,signal:exit.signal?String(exit.signal):null},outputComplete:false});}void cleanup().catch(()=>{});});
   const approvedPeer=await connected;
   const initial=await helper.inspect(proc.pid,performance.now()+1000);if('error' in initial)throw Error('startup_identity_unavailable');
   owned=new OwnedProcessSession(initial,helper,uid,async deadline=>{
    if(activated)await drain.wait(deadline,command=>{if(approvedPeer.destroyed)throw Error('pty_drain_unavailable');approvedPeer.write(command);});
   });clearTimeout(timer);
   const term=proc,session=owned;
   return {pid:term.pid,shell,write:bytes=>term.write(Buffer.from(bytes)),resize:s=>term.resize(s.cols,s.rows),pause:()=>term.pause(),resume:()=>term.resume(),
    activate:async()=>{
     if(activated)throw Error('already_activated');
     if(!approvedPeer.writable)throw Error('startup_socket_closed');
     activated=true;
     await new Promise<void>((resolve,reject)=>approvedPeer.write('A',e=>e?reject(e):resolve()));
    },
    stop:async budget=>{const result=await session.stop(budget);if(result.confirmed)await cleanup();return result;}};
  }catch(error){clearTimeout(timer);await cleanup();if(owned)await owned.stop();/* Unapproved wrapper exits on socket close/10s timeout without user exec. */throw error;}

}
