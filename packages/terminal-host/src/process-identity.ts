import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import type { StopReceipt } from './backend.js';
export interface ProcessIdentity { pid:number; sid:number; uid:number; status:number; birthSec:number; birthUsec:number; tokenError:number; audit:number[] }
export interface Scan { complete:boolean; members:ProcessIdentity[] }
export const incarnation=(p:ProcessIdentity):string=>`${p.pid}:${p.birthSec}:${p.birthUsec}`;
export interface IdentityHelper {
 inspect(pid:number,deadline:number):Promise<ProcessIdentity | {error:number}>;
 scan(sid:number,deadline:number):Promise<Scan>;
 signal(p:ProcessIdentity,signal:15|9,deadline:number):Promise<{error:number}>;
}
/** Timeout kills ONLY this spawned helper, never the subject PID. */
export function runHelper(path:string,args:string[],deadline:number,maxCallMs=1000):Promise<unknown> {
 return new Promise((resolve,reject)=>{
  const remaining=Math.min(maxCallMs,deadline-performance.now());
  if(remaining<=0){reject(Error('helper_deadline'));return;}
  const child=spawn(path,args,{env:{PATH:'/usr/bin:/bin'},stdio:['ignore','pipe','ignore']});
  let bytes=0,output=''; let done=false;
  const finish=(error?:Error,value?:unknown)=>{if(done)return;done=true;clearTimeout(timer);error?reject(error):resolve(value);};
  const timer=setTimeout(()=>{child.kill('SIGKILL');finish(Error('helper_deadline'));},remaining);
  child.stdout.on('data',(data:Buffer)=>{bytes+=data.length;if(bytes>1024*1024){child.kill('SIGKILL');finish(Error('helper_output_limit'));}else output+=data.toString('utf8');});
  child.once('error',error=>finish(error));
  child.once('close',()=>{try{finish(undefined,JSON.parse(output));}catch{finish(Error('helper_invalid_result'));}});
 });
}
function record(v:unknown):v is Record<string,unknown>{return !!v&&typeof v==='object'&&!Array.isArray(v);}
function identity(v:unknown,auditLength:number):v is ProcessIdentity {
 if(!record(v))return false;
 return ['pid','sid','uid','status','birthSec','birthUsec','tokenError'].every(k=>Number.isSafeInteger(v[k])&&Number(v[k])>=0)&&Array.isArray(v.audit)&&v.audit.length===auditLength&&v.audit.every(x=>Number.isSafeInteger(x)&&x>=0&&x<=0xffffffff);
}
export class NativeIdentityHelper implements IdentityHelper {
 constructor(readonly executable:string,private readonly protection:'audit-token'|'pidfd'='audit-token'){}
 private validIdentity(v:unknown):v is ProcessIdentity {return identity(v,this.protection==='audit-token'?8:0);}
 async inspect(pid:number,deadline:number){const r=await runHelper(this.executable,['inspect',String(pid)],deadline);if(this.validIdentity(r))return r;if(record(r)&&Number.isSafeInteger(r.error))return {error:Number(r.error)};throw Error('invalid_identity');}
 async scan(sid:number,deadline:number):Promise<Scan>{const r=await runHelper(this.executable,['list',String(sid)],deadline);if(!record(r)||typeof r.complete!=='boolean'||!Array.isArray(r.members))throw Error('incomplete_scan');const members=r.members.filter((v):v is ProcessIdentity=>this.validIdentity(v));return {complete:r.complete&&r.members.length===members.length,members};}
 async signal(p:ProcessIdentity,sig:15|9,deadline:number){const r=await runHelper(this.executable,['signal',p.sid,p.pid,p.birthSec,p.birthUsec,sig,...p.audit].map(String),deadline);if(!record(r)||!Number.isInteger(r.error))throw Error('invalid_signal_receipt');return {error:Number(r.error)};}
}
const sleep=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
/** Observational containment of this owned SID, not hostile-fork containment. */
export class OwnedProcessSession {
 readonly known=new Map<string,ProcessIdentity>();
 private stopping:Promise<StopReceipt>|undefined;
 constructor(readonly initial:ProcessIdentity,readonly helper:IdentityHelper,readonly uid:number,private readonly beforeAnchor?:(deadline:number)=>Promise<void>){
  if(initial.pid<=1||initial.sid!==initial.pid||initial.uid!==uid||initial.tokenError)throw Error('unbound_initial_identity');
  this.known.set(incarnation(initial),initial);
 }
 stop(budgetMs=5000):Promise<StopReceipt>{
  if(this.stopping)return this.stopping;
  this.stopping=this.observeStop(Math.min(5000,Math.max(1,budgetMs))).finally(()=>{this.stopping=undefined;});return this.stopping;
 }
 private async observeStop(budget:number):Promise<StopReceipt>{
  const began=performance.now(),deadline=began+budget;let empty=0,childrenEmpty=0,lastFailure='deadline';
  const terms=new Set<string>();
  const result=(confirmed:boolean,reason:string):StopReceipt=>({confirmed,reason,elapsedMs:performance.now()-began});
  try{while(performance.now()<deadline){
   const scan=await this.helper.scan(this.initial.sid,deadline);
   if(!scan.complete){lastFailure='incomplete_scan';empty=0;await sleep(Math.min(40,Math.max(0,deadline-performance.now())));continue;}
   const live=scan.members;
   if(live.some(p=>p.uid!==this.uid||p.sid!==this.initial.sid))return result(false,'owner_or_session_changed');
   let knownAlive=false;
   for(const old of this.known.values()){
    const current=await this.helper.inspect(old.pid,deadline);
    if('error' in current){if(current.error!==3)return result(false,'observation_denied');continue;}
    if(incarnation(current)!==incarnation(old))continue;
    if(current.uid!==old.uid||current.sid!==old.sid)return result(false,'owner_or_session_changed');
    knownAlive=true;
   }
   if(!live.length){if(knownAlive)return result(false,'incomplete_scan');if(++empty>=3)return result(true,'observed_stable_empty');}
   else {
    empty=0;
    if(!live.some(p=>this.known.has(incarnation(p))))return result(false,'session_identity_lost');
    for(const p of live)this.known.set(incarnation(p),p);
    // The pre-exec supervisor is our original SID anchor. Retain it while any
    // other member exists, including zombie/reaping observations and late forks.
    childrenEmpty=live.some(p=>p.pid!==this.initial.pid)?0:childrenEmpty+1;
    for(const p of live.sort((a,b)=>Number(a.pid===this.initial.pid)-Number(b.pid===this.initial.pid))){
     if(p.pid===this.initial.pid&&childrenEmpty<3)continue;
     if(p.status===5)continue;
     if(p.tokenError){lastFailure='audit_token_unavailable';continue;}
     // Keep the enrolled anchor alive until the backend proves that every
     // prior PTY byte was delivered. This shares the original stop deadline.
     if(p.pid===this.initial.pid)await this.beforeAnchor?.(deadline);
     const token=incarnation(p)+':'+p.audit.join(',');
     const sig=!terms.has(token)?15:performance.now()-began>=1500?9:null;
     if(sig!==null){const r=await this.helper.signal(p,sig,deadline);if(r.error!==0&&r.error!==3)return result(false,'signal_denied');if(sig===15&&r.error===0)terms.add(token);}
    }
   }
   await sleep(Math.min(40,Math.max(0,deadline-performance.now())));
  }return result(false,lastFailure);}catch(error){const code=error instanceof Error?error.message:'';return result(false,['helper_deadline','helper_invalid_result','helper_output_limit','incomplete_scan','pty_drain_deadline','pty_drain_unavailable'].includes(code)?code:'observation_failed');}
 }
}
