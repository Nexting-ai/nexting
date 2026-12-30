import {spawn} from 'node:child_process';
import {connect,type Socket} from 'node:net';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import type {Readable} from 'node:stream';
import type {Backend,BackendSession,Size,Exit,StopReceipt} from '../../src/backend.js';
const MAX_FRAME=65541;
/** The ConPTY shell inherits its helper's environment. Keep OS/user shell
 * basics, never Electron/Node injection flags or application credentials. */
export function windowsChildEnvironment(source:NodeJS.ProcessEnv=process.env):Record<string,string>{
 const allowed=new Set(['SYSTEMROOT','WINDIR','PATH','PATHEXT','COMSPEC','USERPROFILE','HOMEDRIVE','HOMEPATH','USERNAME','USERDOMAIN','APPDATA','LOCALAPPDATA','TEMP','TMP','PROGRAMDATA','PROGRAMFILES','PROGRAMFILES(X86)','COMMONPROGRAMFILES','COMMONPROGRAMFILES(X86)','LANG','TERM']);
 const environment:Record<string,string>={};for(const [key,value]of Object.entries(source))if(value!==undefined&&allowed.has(key.toUpperCase()))environment[key]=value;
 return environment;
}
/** Stdout supplies one readiness line. All subsequent protocol traffic uses the private pipe. */
export function readHelperReady(stdout:Readable,onReady:(sid:string)=>void,onFailure:()=>void):void {
 let boot=Buffer.alloc(0);
 const stopReading=()=>{
  stdout.off('data',read);
  stdout.resume();
 };
 const read=(chunk:Buffer)=>{
  try{
   const newline=chunk.indexOf(0x0a);
   const prefix=newline<0?chunk:chunk.subarray(0,newline);
   if(boot.length+prefix.length>4096)throw Error('native_boot');
   boot=Buffer.concat([boot,prefix]);
   if(newline<0)return;
   const info:unknown=JSON.parse(boot.toString('utf8'));
   if(!info||typeof info!=='object'||!('type'in info)||info.type!=='listening'||!('sid'in info)||typeof info.sid!=='string'||!/^S-1-\d+(?:-\d+)+$/.test(info.sid))throw Error('native_boot');
   stopReading();
   onReady(info.sid);
  }catch{
   stopReading();
   onFailure();
  }
 };
 stdout.on('data',read);
}
/** Parser is independent of TCP/pipe chunk boundaries and bounds allocation. */
export class NativeFrames {
 private buffer=Buffer.alloc(0);
 constructor(private readonly receive:(type:number,id:number,payload:Buffer)=>void){}
 push(chunk:Uint8Array){
  if(this.buffer.length+chunk.length>1048576)throw Error('native_frame_overflow');
  this.buffer=Buffer.concat([this.buffer,chunk]);
  while(this.buffer.length>=4){const length=this.buffer.readUInt32BE(0);if(length<5||length>MAX_FRAME)throw Error('native_frame_length');if(this.buffer.length<length+4)return;
   const type=this.buffer[4]!,id=this.buffer.readUInt32BE(5),payload=Buffer.from(this.buffer.subarray(9,length+4));this.buffer=this.buffer.subarray(length+4);this.receive(type,id,payload);
  }
 }
}
export function nativeFrame(type:number,id:number,payload:Uint8Array=new Uint8Array()):Buffer{
 if(payload.length>65536)throw Error('native_frame_length');const frame=Buffer.alloc(9+payload.length);frame.writeUInt32BE(payload.length+5);frame[4]=type;frame.writeUInt32BE(id,5);frame.set(payload,9);return frame;
}
/** Credits bound both native reads and the paused JS queue without blocking ACKs. */
export class NativeOutputWindow {
 private paused=false;private queuedBytes=0;private credit=0;private queue:Buffer[]=[];private exitValue:Exit|undefined;
 constructor(private readonly output:(bytes:Uint8Array)=>void,private readonly exited:(exit:Exit)=>void,private readonly returned:(bytes:number)=>void){}
 receive(payload:Buffer){if(!payload.length||payload.length>65536)throw Error('native_output_size');if(this.credit+this.queuedBytes+payload.length>65536)throw Error('native_credit_overflow');if(this.paused){if(this.queuedBytes+payload.length>65536)throw Error('native_credit_overflow');this.queue.push(payload);this.queuedBytes+=payload.length;return;}this.output(payload);this.credit+=payload.length;this.flushCredit();}
 exit(value:Exit){this.exitValue=value;this.flushExit();}
 pause(){this.paused=true;}
 resume(){this.paused=false;while(this.queue.length&&!this.paused){const payload=this.queue.shift()!;this.queuedBytes-=payload.length;this.receive(payload);}this.flushCredit();this.flushExit();}
 private flushCredit(){if(!this.paused&&this.credit){const credit=this.credit;this.credit=0;this.returned(credit);}}
 private flushExit(){if(!this.queue.length&&this.exitValue){const exit=this.exitValue;this.exitValue=undefined;this.exited(exit);}}
}
function sizeBytes(size:Size){if(!Number.isInteger(size.cols)||!Number.isInteger(size.rows)||size.cols<2||size.cols>1000||size.rows<1||size.rows>1000)throw Error('invalid_size');const b=Buffer.alloc(4);b.writeUInt16BE(size.cols);b.writeUInt16BE(size.rows,2);return b;}
/** Each helper owns a single unnamed Job. No PID is accepted for termination. */
export function createWindowsBackend(options:{nativeDirectory:string}):Backend {
 return {async create(size:Size,events:{output(bytes:Uint8Array):void;exit(exit:Exit):void}):Promise<BackendSession>{
  sizeBytes(size);if(process.platform!=='win32')throw Error('windows_required');
  const nonce=randomBytes(32).toString('hex'),path=`\\\\.\\pipe\\nexting-terminal-${randomBytes(24).toString('hex')}`;
  const child=spawn(join(options.nativeDirectory,'terminal-conpty.exe'),[],{stdio:['pipe','pipe','ignore'],windowsHide:true,env:windowsChildEnvironment()});
  let socket:Socket|undefined,ended=false,nextId=1,sid='',pid=0,shell='';
  let returnCredit=(bytes:number)=>{void bytes;};
  const output=new NativeOutputWindow(events.output,events.exit,bytes=>returnCredit(bytes));
  const timedOut=new Set<number>();
  const pending=new Map<number,{resolve:(ok:boolean)=>void;timer:ReturnType<typeof setTimeout>}>();
  let rejectReady:(error:Error)=>void=()=>{},resolveReady:()=>void=()=>{};
  const ready=new Promise<void>((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});
  const fail=()=>{if(ended)return;ended=true;rejectReady(Error('native_helper_unavailable'));for(const p of pending.values()){clearTimeout(p.timer);p.resolve(false);}pending.clear();socket?.destroy();};
  child.once('error',fail);child.once('exit',fail);
  const parser=new NativeFrames((type,id,payload)=>{
   if(type===0x80&&id===0){const info:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(payload));if(!info||typeof info!=='object'||!('pid'in info)||!Number.isInteger(info.pid)||Number(info.pid)<=0||!('shell'in info)||typeof info.shell!=='string'||!('sid'in info)||info.sid!==sid)throw Error('native_identity');pid=Number(info.pid);shell=info.shell;resolveReady();}
   else if(type===0x80){if(payload.length!==1||(payload[0]!==0&&payload[0]!==1))throw Error('native_reply');const p=pending.get(id);if(!p){if(timedOut.delete(id))return;throw Error('native_unknown_reply');}pending.delete(id);clearTimeout(p.timer);p.resolve(payload[0]===1);}
   else if(type===0x81&&id===0){output.receive(payload);}
   else if(type===0x82&&id===0&&payload.length===4){output.exit({exitCode:payload.readInt32BE(0),signal:null});}
   else throw Error('native_message');
  });
  readHelperReady(child.stdout,readySid=>{
   if(ended)return;
   sid=readySid;
   socket=connect(path);socket.once('connect',()=>socket!.write(nonce));socket.on('error',fail);socket.on('close',fail);socket.on('data',(data:Buffer)=>{try{parser.push(data);}catch{fail();}});
  },fail);
  child.stdin.end(JSON.stringify({path,nonce,parentPid:process.pid,cols:size.cols,rows:size.rows})+'\n');
  const deadline=setTimeout(()=>{fail();child.kill();},10000);
  try{await ready;}finally{clearTimeout(deadline);}
  const command=(type:number,payload=Buffer.alloc(0),budget=5000):Promise<boolean>=>{
   if(ended||!socket||socket.writableLength>65536||pending.size>=128||timedOut.size>=4096)return Promise.resolve(false);
   const id=nextId++;if(id>0xffffffff){fail();return Promise.resolve(false);}
   return new Promise(resolve=>{const timer=setTimeout(()=>{pending.delete(id);timedOut.add(id);resolve(false);},budget);pending.set(id,{resolve,timer});socket!.write(nativeFrame(type,id,payload));});
  };
  const fire=(type:number,payload=Buffer.alloc(0))=>{if(ended)throw Error('native_helper_unavailable');void command(type,payload);};
  returnCredit=bytes=>{const payload=Buffer.alloc(4);payload.writeUInt32BE(bytes);fire(7,payload);};
  return {pid,shell,activate:async()=>{if(!await command(1))throw Error('activation_unknown');},write:async bytes=>{if(!await command(2,Buffer.from(bytes)))throw Error('input_delivery_unknown');},resize:async value=>{if(!await command(3,sizeBytes(value)))throw Error('resize_delivery_unknown');},pause:()=>output.pause(),resume:()=>output.resume(),
   stop:async(budgetMs=5000):Promise<StopReceipt>=>{const start=performance.now();const budget=Math.max(0,Math.min(5000,Math.floor(budgetMs)));if(!Number.isFinite(budget))return{confirmed:false,reason:'invalid_budget',elapsedMs:0};const b=Buffer.alloc(4);b.writeUInt32BE(budget);const confirmed=await command(6,b,budget);if(confirmed){socket?.end();}return{confirmed,reason:confirmed?'job_empty':'job_stop_unknown',elapsedMs:performance.now()-start};},
  };
 }};
}
