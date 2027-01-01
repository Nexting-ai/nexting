import {createServer,type Socket} from 'node:net';
import {lstat,chmod,mkdir,unlink} from 'node:fs/promises';
import {dirname} from 'node:path';
import {timingSafeEqual} from 'node:crypto';
import {spawn} from 'node:child_process';
import {monotonicTimeMs} from './monotonic-clock.js';
import {parseIpcJson} from './strict-json.js';
const bootNonce=/^[a-f0-9]{64}$/;
/** Read kernel credentials on a dup of this accepted socket, never a supplied PID. */
export function unixPeerCredentials(helper:string,socket:Socket):Promise<{uid:number;pid?:number}>{
 return new Promise((resolve,reject)=>{
  const child=spawn(helper,['peer'],{env:{PATH:'/usr/bin:/bin'},stdio:['ignore','pipe','ignore',socket]});let text='';let settled=false;
  const finish=(error?:Error,value?:{uid:number;pid?:number})=>{if(settled)return;settled=true;clearTimeout(timer);error?reject(error):resolve(value!);};
  const timer=setTimeout(()=>{child.kill('SIGKILL');finish(Error('peer_deadline'));},1000);
  child.stdout!.on('data',(b:Buffer)=>{text+=b.toString();if(text.length>512){child.kill('SIGKILL');finish(Error('peer_overflow'));}});
  child.once('error',e=>finish(e));child.once('close',code=>{try{
   const v:unknown=JSON.parse(text);
   if(code!==0||!v||typeof v!=='object'||!('uid'in v)||typeof v.uid!=='number'||!Number.isSafeInteger(v.uid)||v.uid<0)throw Error('peer_schema');
   if('pid'in v&&(typeof v.pid!=='number'||!Number.isSafeInteger(v.pid)||v.pid<=0))throw Error('peer_schema');
   finish(undefined,{uid:v.uid,...('pid'in v?{pid:Number(v.pid)}:{})});
  }catch{finish(Error('peer_unknown'));}});
 });
}
export async function macPeerUid(helper:string,socket:Socket):Promise<number>{return (await unixPeerCredentials(helper,socket)).uid;}
export interface PrivateIpcOptions {
 path:string;nonce:string;uid:number;
 verifyPeer(socket:Socket):Promise<number>;
 /** Authenticated supervisor/native endpoint. Payload still needs strict application schema. */
 onRequest(request:unknown,send:(response:unknown)=>boolean,disconnect:()=>void,receivedAt:number):Promise<void>;
 onDisconnect?():void;
}
/** Bounded length-prefixed JSON, one authenticated supervisor per boot nonce. */
export async function listenPrivateIpc(options:PrivateIpcOptions){
 if(!bootNonce.test(options.nonce))throw Error('invalid_boot_nonce');
 const directory=dirname(options.path);await mkdir(directory,{recursive:true,mode:0o700});
 const stat=await lstat(directory);if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==options.uid||(stat.mode&0o077)!==0)throw Error('insecure_ipc_directory');
 try{await lstat(options.path);throw Error('ipc_path_exists');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 const sockets=new Set<Socket>();let authenticated:Socket|undefined;
 const server=createServer(socket=>{
  socket.pause();sockets.add(socket);let ready=false,closed=false,pending=0,buffer=Buffer.alloc(0);
  const stop=()=>{if(closed)return;closed=true;socket.destroy();};
  const send=(response:unknown)=>{if(closed){return false;}const data=Buffer.from(JSON.stringify(response));if(data.length>1024*1024||socket.writableLength+data.length+4>32*1024*1024){stop();return false;}const header=Buffer.alloc(4);header.writeUInt32BE(data.length);socket.write(Buffer.concat([header,data]));return true;};
  const timeout=setTimeout(stop,2000);
  socket.on('close',()=>{clearTimeout(timeout);sockets.delete(socket);if(authenticated===socket){authenticated=undefined;options.onDisconnect?.();}});
  socket.on('error',stop);
  socket.on('data',(data:Buffer)=>{
   if(buffer.length+data.length>1024*1024+4){stop();return;}buffer=Buffer.concat([buffer,data]);
   while(buffer.length>=4){const length=buffer.readUInt32BE(0);if(length<2||length>1024*1024){stop();return;}if(buffer.length<length+4)return;
    const packet=buffer.subarray(4,length+4);buffer=buffer.subarray(length+4);let message:unknown;
    try{message=parseIpcJson(new TextDecoder('utf-8',{fatal:true}).decode(packet));}catch{stop();return;}
    if(!ready){if(authenticated||!message||typeof message!=='object'||Array.isArray(message)||Object.keys(message).sort().join(',')!=='nonce,type'||!('type'in message)||message.type!=='hello'||!('nonce'in message)||typeof message.nonce!=='string'||!bootNonce.test(message.nonce)||!timingSafeEqual(Buffer.from(message.nonce),Buffer.from(options.nonce))){stop();return;}ready=true;authenticated=socket;clearTimeout(timeout);send({type:'ready'});continue;}
    if(++pending>128){stop();return;}const receivedAt=monotonicTimeMs();
    // The manager owns decision ordering and prioritizes policy/OS/STOP. A
    // second IPC-wide await chain would hide those updates behind snapshots.
    void options.onRequest(message,send,stop,receivedAt).catch(()=>stop()).finally(()=>{pending--;});
   }
  });
  void options.verifyPeer(socket).then(uid=>{if(uid!==options.uid)stop();else if(!closed)socket.resume();}).catch(stop);
 });
 await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(options.path,resolve);});await chmod(options.path,0o600);
 return {close:async()=>{for(const socket of sockets)socket.destroy();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));try{await unlink(options.path);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}}};
}
