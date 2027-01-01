import {randomBytes} from 'node:crypto';
import {performance} from 'node:perf_hooks';

/** One private, unpredictable in-band barrier per PTY. The wrapper writes it
 * only after its children are gone; only earlier output reaches the parser.
 * Unlike a timer or node-pty's forced close, seeing it proves stream order. */
export class PtyDrainBarrier {
 private marker:Buffer|undefined;
 private held=Buffer.alloc(0);
 private finished=false;
 private requested=false;
 private failed=false;
 private readonly waiters=new Set<{resolve:()=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
 constructor(private readonly output:(bytes:Uint8Array)=>void,private readonly drained:()=>void){}
 get complete(){return this.finished;}
 accept(bytes:Uint8Array){
  if(this.finished)return; // no managed writer remains beyond the barrier
  if(!this.marker){this.output(bytes);return;}
  const data=Buffer.concat([this.held,bytes]);const at=data.indexOf(this.marker);
  if(at>=0){
   if(at)this.output(data.subarray(0,at));this.held=Buffer.alloc(0);this.finished=true;
   this.drained();
   for(const waiter of this.waiters){clearTimeout(waiter.timer);waiter.resolve();}this.waiters.clear();return;
  }
  const keep=Math.min(this.marker.length-1,data.length),emit=data.length-keep;
  if(emit)this.output(data.subarray(0,emit));this.held=Buffer.from(data.subarray(emit));
 }
 wait(deadline:number,send:(command:Buffer)=>void):Promise<void>{
  if(this.finished)return Promise.resolve();
  if(this.failed)return Promise.reject(Error('pty_drain_unavailable'));
  if(!this.requested){
   this.requested=true;const nonce=randomBytes(32).toString('hex');
   this.marker=Buffer.from(`__NEXTING_DRAIN_${nonce}__`);
   try{send(Buffer.from(`D${nonce}\n`));}catch{this.failed=true;return Promise.reject(Error('pty_drain_unavailable'));}
  }
  if(this.finished)return Promise.resolve();
  const remaining=deadline-performance.now();if(remaining<=0)return Promise.reject(Error('pty_drain_deadline'));
  return new Promise((resolve,reject)=>{
   const waiter={resolve,reject,timer:setTimeout(()=>{this.waiters.delete(waiter);reject(Error('pty_drain_deadline'));},remaining)};this.waiters.add(waiter);
  });
 }
 unavailable(){this.failed=true;for(const waiter of this.waiters){clearTimeout(waiter.timer);waiter.reject(Error('pty_drain_unavailable'));}this.waiters.clear();}
}
