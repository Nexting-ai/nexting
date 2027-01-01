const READ_BATCH_BYTES = 8192;
type ReadBatch = { owner: object; parts: Uint8Array[]; bytes: number };

/** One host decision queue; priority control cannot be starved by queued output. */
export class DecisionQueue {
 private running=false;
 private high:(()=>Promise<void>)[]=[];
 private normal:(()=>Promise<void>)[]=[];
 private pendingRead?: ReadBatch;
 run<T>(fn:()=>T|Promise<T>,priority=false):Promise<T>{
  this.pendingRead = undefined;
  return new Promise<T>((resolve,reject)=>{
   (priority?this.high:this.normal).push(async()=>{try{resolve(await fn());}catch(e){reject(e);}});
   void this.drain();
  });
 }
 /** Combine only adjacent reads that have yet to enter the parser. */
 runOutput(owner: object, bytes: Uint8Array, write: (batch: Uint8Array) => Promise<void>): void {
  const tail = this.pendingRead;
  if (tail?.owner === owner && tail.bytes + bytes.length <= READ_BATCH_BYTES) {
   tail.parts.push(bytes);
   tail.bytes += bytes.length;
   return;
  }
  const batch: ReadBatch = { owner, parts: [bytes], bytes: bytes.length };
  this.pendingRead = batch;
  this.normal.push(async () => {
   if (this.pendingRead === batch) this.pendingRead = undefined;
   await write(batch.parts.length === 1 ? batch.parts[0]! : Buffer.concat(batch.parts, batch.bytes));
  });
  void this.drain();
 }
 /** Called only at a snapshot chunk boundary. Safety decisions may interleave;
  * ordinary parser/input/resize work must retain the snapshot cut ordering. */
 async checkpoint():Promise<void>{while(this.high.length)await this.high.shift()!();}
 private async drain(){if(this.running)return;this.running=true;try{while(this.high.length||this.normal.length)await (this.high.shift()??this.normal.shift())!();}finally{this.running=false;}}
}
