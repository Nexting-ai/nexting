import {CHANNELS,type Channel} from '../../../../shared/remote-terminal/src/protocol.js';

/** Bounded manager -> native IPC pipeline. A native ACK accepts one frame;
 * waiting for every ACK serially adds one native tick per snapshot chunk. */
export class TerminalHostOutputQueue {
 private ended=false;
 private readonly lanes={control:{queue:[] as Uint8Array[],bytes:0,count:0,running:false},output:{queue:[] as Uint8Array[],bytes:0,count:0,running:false}};
 constructor(private readonly send:(channel:Channel,bytes:Uint8Array)=>Promise<unknown>,private readonly failed:()=>void){}
 enqueue(channel:Channel,bytes:Uint8Array){
  if(this.ended)return;
  const control=channel===CHANNELS.control,lane=control?this.lanes.control:this.lanes.output;
  if(lane.count+1>(control?128:2304)||lane.bytes+bytes.length>(control?65536:18*1048576)){this.close();this.failed();return;}
  lane.queue.push(bytes);lane.bytes+=bytes.length;lane.count++;
  if(!lane.running){lane.running=true;queueMicrotask(()=>{void this.drain(control);});}
 }
 discardOutput(){const lane=this.lanes.output;for(const bytes of lane.queue){lane.bytes-=bytes.length;lane.count--;}lane.queue=[];}
 close(){this.ended=true;this.discardOutput();const lane=this.lanes.control;for(const bytes of lane.queue){lane.bytes-=bytes.length;lane.count--;}lane.queue=[];}
 private async drain(control:boolean){
  const lane=control?this.lanes.control:this.lanes.output,channel=control?CHANNELS.control:CHANNELS.output;
  try {while(!this.ended&&lane.queue.length){
   const batch=lane.queue.splice(0,16);
   // Calls are issued in channel order before awaiting. The native worker
   // retains ordered channel queues; at most 32 requests are outstanding.
   await Promise.all(batch.map(async bytes=>{try{if(!this.ended)await this.send(channel,bytes);}finally{lane.bytes-=bytes.length;lane.count--;}}));
  }}catch{if(!this.ended){this.close();this.failed();}}finally{lane.running=false;}
 }
}
