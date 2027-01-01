import {randomUUID,createHash} from 'node:crypto';
import {monotonicTimeMs} from './monotonic-clock.js';
import {assertContext,assertDirection,decodeFrame,encodeFrame,CHANNELS,LIMITS,ProtocolError,type AuthenticatedContext,type Channel,type Frame,type FrameHeader,type SessionInfo} from '@nexting/remote-terminal';
import {createHostRuntime,type HostRuntime} from '@nexting/remote-terminal/host';
import {initialState,reduce,contentDenial,ptyDenial,type State,type Event,type Challenge,type Purpose,type Effect,type Identity} from '@nexting/remote-terminal/trusted-policy';
import type {Backend,BackendSession,Exit,StopReceipt} from './backend.js';
import {DecisionQueue} from './queue.js';
type StripCommon<T> = T extends unknown ? Omit<T,keyof import('@nexting/remote-terminal').Common> : never;
type Reply=StripCommon<FrameHeader>;
export type Sink=(frame:Uint8Array,channel:Channel)=>boolean;
const OUTPUT_FRAME_BYTES = 8192;
const OUTPUT_FLUSH_MS = 16;
interface Connection {context:AuthenticatedContext;sink:Sink;open:boolean;pending:number;finalOutput:Map<string,FinalOutput>}
interface Attachment {connection:string;epoch:bigint;snapshotId:string;cut:string;ack:bigint;sent:bigint;pending:Uint8Array[];pendingBytes:number;flushTimer?:ReturnType<typeof setTimeout>;lastInput:bigint;lastHash:string|null;resizeSeq:bigint;tokens:number;refill:number;deadline:number}
type FinalOutput = Pick<Attachment, 'epoch' | 'ack' | 'sent' | 'snapshotId' | 'cut' | 'deadline'> & {lockEpoch:bigint};
interface Session {id:string;name:string;createdAt:string;backend:BackendSession;runtime:HostRuntime|null;cols:number;rows:number;attachment?:Attachment;offset:string;queued:number;warnings:number;ended:boolean;stopReceipt?:StopReceipt;stopPromise?:Promise<void>}
interface ListPage {connection:string;policyVersion:bigint;stopGeneration:bigint;expires:number;sessions:SessionInfo[];bytes:number}
interface CreateRecord {fingerprint:string;sessionId:string|null;error?:string}
export interface ManagerOptions {identity:Omit<Identity,'managerEpoch'>;osOwner:string;osSession:string;backend:Backend;scrollback?:number;clock?:()=>number}
export interface StopIntent {stopId:string;managerEpoch:string|null;ptyId:string|null;stopGeneration:string}
export interface PolicyReceipt {version:string;stopGeneration:string;enabled:boolean;newSessionsAllowed:boolean;confirmedAt:number;pendingStops:StopIntent[]}
export interface IntentReceipt extends StopIntent {status:'terminated'|'unknown';confirmed:boolean}
export interface ConnectionHandle {receive(bytes:Uint8Array,channel:Channel):Promise<void>;disconnect():Promise<void>}
export class TerminalSessionManager {
 readonly identity:Identity;
 private state:State;
 private readonly queue=new DecisionQueue();
 private readonly sessions=new Map<string,Session>();
 private readonly connections=new Map<string,Connection>();
 private readonly creates=new Map<string,CreateRecord>();
 private authorityRevision=0;
 private readonly intents=new Map<string,StopIntent>();
 private unresolvedPriorEpoch=false;
 private cloudAccessAllowed=false;
 private newSessionsAllowed=true;
 private creationRevision=0;
 private locallyStopped=false;
 private authAttempts:number[]=[];
 private readonly listPages=new Map<string,ListPage>();
 private localPage:{cursor:string;expires:number;sessions:SessionInfo[]}|undefined;
 private readonly controllerAuthAttempts=new Map<string,number[]>();
 private readonly intentTargets=new Map<string,Set<string>>();
 private readonly clock:()=>number;
 constructor(private readonly options:ManagerOptions){this.identity=Object.freeze({...options.identity,managerEpoch:randomUUID()});this.clock=options.clock??monotonicTimeMs;this.state=initialState(this.identity,options.osOwner,options.osSession,this.clock());}
 monotonicNow():number{return this.clock();}
 nativeDisconnected():Promise<void>{this.authorityRevision++;return this.queue.run(()=>{
  // Local loss is not a native observation and must not consume its revision.
  this.state={...this.state,lock:'unknown',lockEpoch:this.state.lockEpoch+1n,lockConfirmedAt:null,connections:this.state.connections.map(c=>({...c,challenge:null,grant:null,takeoverProof:null})),ptys:this.state.ptys.map(p=>({...p,ready:false,attachEpoch:p.writer?p.attachEpoch+1n:p.attachEpoch}))};this.reconcile();
 },true);}
 /** Trusted supervisor/native adapter ONLY. Never dispatch inbound JSON as Event. */
 trustedUpdate(event:Extract<Event,{kind:'policy'|'osObservation'}>):Promise<void>{
  if(event.kind==='policy'?(event.version!==this.state.policyVersion||event.stopGeneration!==this.state.stopGeneration||event.enabled!==this.state.enabled):(event.transition||event.osOwner!==this.state.osOwner||event.osSession!==this.state.osSession||event.lock!==this.state.lock||event.available!==this.state.sessionAvailable))this.authorityRevision++;
  return this.queue.run(()=>{this.apply(event);if(event.kind==='policy')this.cloudAccessAllowed=event.enabled;this.completeBarrier();},true);
 }
 /** Verified Cloud policy. Per-PTY generation advances must not kill unrelated PTYs. */
 applyPolicyReceipt(receipt:PolicyReceipt):Promise<void>{
  if(receipt.newSessionsAllowed!==this.newSessionsAllowed)this.creationRevision++;
  if(receipt.version!==String(this.state.policyVersion)||receipt.stopGeneration!==String(this.state.stopGeneration)||receipt.enabled!==this.state.enabled)this.authorityRevision++;
  return this.queue.run(()=>{
   const version=BigInt(receipt.version),generation=BigInt(receipt.stopGeneration);
   if(version<this.state.policyVersion||generation<this.state.stopGeneration)throw new ProtocolError('stale_policy');
   // Validate with the immutable reducer BEFORE projecting selective stop coverage.
   const preview=reduce(this.state,{kind:'policy',identity:this.identity,version,stopGeneration:generation,enabled:receipt.enabled,confirmedAt:receipt.confirmedAt},this.clock());
   if(preview.error)throw new ProtocolError(preview.error);
   const all=new Map(this.intents);
   for(const intent of receipt.pendingStops){
    if(!/^[A-Za-z0-9._:-]{1,128}$/.test(intent.stopId)||BigInt(intent.stopGeneration)>generation)throw new ProtocolError('invalid_stop_intent');
    const prior=all.get(intent.stopId);if(prior&&JSON.stringify(prior)!==JSON.stringify(intent))throw new ProtocolError('stop_conflict');all.set(intent.stopId,Object.freeze({...intent}));
   }
   // The first authoritative policy establishes an empty manager's baseline.
   // Only a previously active manager needs intent coverage for a generation advance.
   if(this.state.policyConfirmedAt!==null&&generation>this.state.stopGeneration&&receipt.enabled&&![...all.values()].some(i=>BigInt(i.stopGeneration)>this.state.stopGeneration))throw new ProtocolError('missing_stop_intent');
   this.intents.clear();for(const [key,value]of all)this.intents.set(key,value);
   this.cloudAccessAllowed=receipt.enabled&&receipt.pendingStops.length===0;
   this.newSessionsAllowed=receipt.newSessionsAllowed;
   this.unresolvedPriorEpoch=receipt.pendingStops.some(i=>i.managerEpoch!==this.identity.managerEpoch);
   const targets=new Set<string>();
   for(const intent of receipt.pendingStops){
    if(!this.intentTargets.has(intent.stopId))this.intentTargets.set(intent.stopId,new Set([...this.sessions.values()].filter(s=>intent.ptyId===null||s.id===intent.ptyId).map(s=>s.id)));
    if(intent.managerEpoch!==null&&intent.managerEpoch!==this.identity.managerEpoch)continue;
    for(const session of this.sessions.values())if(this.intentTargets.get(intent.stopId)!.has(session.id)){targets.add(session.id);const p=this.state.ptys.find(p=>p.id===session.id);if(p?.state==='running')this.apply({kind:'stop',identity:this.identity,ptyId:session.id,stopId:intent.stopId});else if(p?.state==='stopping'&&!session.stopPromise&&!session.stopReceipt?.confirmed)void this.stopBackend(session,p.stopId!);}
   }
   if(receipt.enabled){this.state={...this.state,ptys:this.state.ptys.map(p=>!targets.has(p.id)&&p.state==='running'?{...p,bornGeneration:generation}:p)};}
   this.apply({kind:'policy',identity:this.identity,version,stopGeneration:generation,enabled:receipt.enabled,confirmedAt:receipt.confirmedAt});
   this.completeBarrier();
  },true);
 }
 /** A new epoch is never proof that a previous epoch's processes disappeared. */
 stopIntentReceipts():IntentReceipt[]{return [...this.intents.values()].map(i=>{
  const targets=this.intentTargets.get(i.stopId);
  const matches=[...this.sessions.values()].filter(s=>targets?.has(s.id));
  const ownedEpoch=i.managerEpoch===this.identity.managerEpoch;
  const confirmed=ownedEpoch&&(i.ptyId===null||matches.length===1)&&matches.every(s=>s.stopReceipt?.confirmed);
  return {...i,status:confirmed?'terminated':'unknown',confirmed};
 });}
 /** Context is obtained from authenticated ticket+DTLS endpoints, never payload. */
 connect(context:AuthenticatedContext,sink:Sink):Promise<ConnectionHandle>{return this.queue.run(()=>{
  if(this.locallyStopped||!this.cloudAccessAllowed||this.unresolvedPriorEpoch)throw new ProtocolError('stops_pending');
  if(context.accountId!==this.identity.accountId||context.hostId!==this.identity.hostId||context.managerEpoch!==this.identity.managerEpoch)throw new ProtocolError('identity_mismatch');
  const c:Connection={context:Object.freeze({...context}),sink,open:true,pending:0,finalOutput:new Map()};
  this.apply({kind:'connect',identity:this.identity,peer:{connectionId:context.transportId,controllerId:context.controllerId},scope:context.scope,policyVersion:BigInt(context.policyVersion),stopGeneration:BigInt(context.stopGeneration)});
  this.connections.set(context.transportId,c);
  return {receive:async(bytes,channel)=>{
   if(!c.open)throw new ProtocolError('connection_closed');
   const frame=decodeFrame(bytes,channel);assertContext(frame.header,c.context);assertDirection(frame.header,'controller');
   if(c.pending>=128)throw new ProtocolError('request_backpressure');c.pending++;
   try{await this.queue.run(()=>this.command(c,frame),frame.header.type==='terminate'||frame.header.type==='detach');}finally{c.pending--;}
  },disconnect:()=>this.queue.run(()=>this.disconnect(c),true)};
 });}
 private apply(event:Event){const result=reduce(this.state,event,this.clock());this.state=result.state;for(const effect of result.effects)this.effect(effect);this.reconcile();if(result.error)throw new ProtocolError(result.error);}
 private effect(effect:Effect){if(effect.kind==='terminate'){const s=this.sessions.get(effect.ptyId);if(s)void this.stopBackend(s,effect.stopId);}else this.fence(effect.ptyId,'attachment_fenced');}
 private reconcile(){for(const s of this.sessions.values()){const p=this.state.ptys.find(p=>p.id===s.id);if(s.attachment&&(!p||p.writer!==s.attachment.connection||p.attachEpoch!==s.attachment.epoch||p.state!=='running'))this.fence(s.id,'attachment_fenced');}}
 private fence(id:string,reason:string){const s=this.sessions.get(id);if(!s?.attachment)return;const c=this.connections.get(s.attachment.connection);if(c)this.send(c,{type:'accessSuspended',reason});const a=s.attachment;if(a){this.state={...this.state,ptys:this.state.ptys.map(p=>p.id===id&&p.writer===a.connection&&p.attachEpoch===a.epoch?{...p,writer:null,ready:false,attachEpoch:p.attachEpoch+1n}:p)};}this.clearAttachment(s);}
 private disconnect(c:Connection){if(!c.open)return;c.open=false;c.finalOutput.clear();this.apply({kind:'disconnect',connectionId:c.context.transportId});this.connections.delete(c.context.transportId);for(const [key,page]of this.listPages)if(page.connection===c.context.transportId)this.listPages.delete(key);}
 private send(c:Connection,reply:Reply,payload?:Uint8Array,requestId:string=randomUUID()):boolean {
  if(!c.open)return false;
  const header={...c.context,v:1,requestId,...reply};
  // Do not put authenticated account/controller/scope into the strict wire header.
  const {accountId:_a,controllerId:_b,scope:_s,...wire}=header;
  const h=wire as FrameHeader;
  try{const ok=c.sink(encodeFrame(h,payload),['snapshotBegin','snapshotChunk','snapshotEnd','output'].includes(h.type)?CHANNELS.output:CHANNELS.control);if(!ok)this.disconnect(c);return ok;}catch{this.disconnect(c);return false;}
 }
 private deny(c:Connection){this.apply({kind:'tick'});if(this.locallyStopped||!this.cloudAccessAllowed||this.unresolvedPriorEpoch)throw new ProtocolError('stops_pending');const denial=contentDenial(this.state,c.context.transportId,this.clock());if(denial)throw new ProtocolError(denial);}
 private session(id:string):Session {const s=this.sessions.get(id);if(!s||s.ended)throw new ProtocolError('pty_not_running');return s;}
 private attached(c:Connection,id:string,epoch:string,snapshot=false):Session {
  if(this.locallyStopped||!this.cloudAccessAllowed||this.unresolvedPriorEpoch)throw new ProtocolError('stops_pending');
  this.apply({kind:'tick'});const denial=ptyDenial(this.state,c.context.transportId,id,BigInt(epoch),this.clock(),snapshot);if(denial)throw new ProtocolError(denial);
  const s=this.session(id);if(!s.attachment||s.attachment.epoch!==BigInt(epoch)||s.attachment.connection!==c.context.transportId)throw new ProtocolError('attachment_fenced');return s;
 }
 private completedOutput(c:Connection,id:string,epoch:string):FinalOutput | undefined {
  const output = c.finalOutput.get(id);
  if (!output || output.epoch !== BigInt(epoch)) return;
  this.deny(c);
  if (output.lockEpoch !== this.state.lockEpoch) throw new ProtocolError('attachment_fenced');
  return output;
 }
 private async command(c:Connection,{header:h,payload}:Frame){
  if(!c.open)throw new ProtocolError('connection_closed');
  try {
   // Header policy echoes never replace current authoritative state.
   if(h.policyVersion!==String(this.state.policyVersion)||h.stopGeneration!==String(this.state.stopGeneration))throw new ProtocolError('policy_mismatch');
   switch(h.type){
    case 'hello':this.send(c,{type:'hello',capabilities:['terminal.pty.v1','terminal.snapshot.xterm.v1']},undefined,h.requestId);return;
    case 'list':this.deny(c);this.sendList(c,h.cursor,h.requestId);return;
    case 'create':await this.create(c,h);return;
    case 'attach':case 'takeover':this.deny(c);await this.attach(c,h.ptyId,h.expectedAttachEpoch,h.type==='takeover');return;
    case 'snapshotApplied':{
     const final = this.completedOutput(c, h.ptyId, h.attachEpoch);
     if (final) {
      if (h.snapshotId !== final.snapshotId || h.cutOffset !== final.cut || this.clock() > final.deadline) throw new ProtocolError('snapshot_mismatch');
      return;
     }
     const s=this.attached(c,h.ptyId,h.attachEpoch,true),a=s.attachment!;
     if(h.snapshotId!==a.snapshotId||h.cutOffset!==a.cut||this.clock()>a.deadline)throw new ProtocolError('snapshot_mismatch');
     this.apply({kind:'snapshotApplied',connectionId:c.context.transportId,ptyId:s.id,attachEpoch:a.epoch});
     if (!this.flushOutput(s, a)) return;
     this.send(c,{type:'ready',ptyId:s.id,attachEpoch:String(a.epoch),nextOffset:s.offset});return;
    }
    case 'input':{
     const s=this.attached(c,h.ptyId,h.attachEpoch),a=s.attachment!;const seq=BigInt(h.inputSeq),hash=createHash('sha256').update(payload).digest('hex');
     if(seq===a.lastInput&&a.lastHash===hash){this.send(c,{type:'inputAccepted',ptyId:s.id,attachEpoch:h.attachEpoch,inputSeq:h.inputSeq},undefined,h.requestId);return;}
     if(seq!==a.lastInput+1n)throw new ProtocolError('input_sequence');
     const now=this.clock();a.tokens=Math.min(LIMITS.paste+12,a.tokens+(now-a.refill)*65.536);a.refill=now;if(payload.length>a.tokens)throw new ProtocolError('input_rate_limited');a.tokens-=payload.length;
     // Reserve before write: any synchronous failure is uncertain and never replayed.
     a.lastInput=seq;a.lastHash=null;try{await s.backend.write(payload);}catch{this.fence(s.id,'input_delivery_unknown');throw new ProtocolError('input_delivery_unknown');}a.lastHash=hash;
     this.send(c,{type:'inputAccepted',ptyId:s.id,attachEpoch:h.attachEpoch,inputSeq:h.inputSeq},undefined,h.requestId);return;
    }
    case 'resize':{
     const s=this.attached(c,h.ptyId,h.attachEpoch),a=s.attachment!;if(BigInt(h.resizeSeq)<=a.resizeSeq)throw new ProtocolError('resize_sequence');
     if (!this.flushOutput(s, a)) return;
     a.resizeSeq=BigInt(h.resizeSeq);await s.runtime!.resize(h.cols,h.rows);await s.backend.resize(h);s.cols=h.cols;s.rows=h.rows;
     this.send(c,{type:'sizeApplied',ptyId:s.id,attachEpoch:h.attachEpoch,resizeSeq:h.resizeSeq,cols:h.cols,rows:h.rows},undefined,h.requestId);return;
    }
    case 'outputAck': {
     const output = this.completedOutput(c, h.ptyId, h.attachEpoch) ?? this.attached(c, h.ptyId, h.attachEpoch).attachment!;
     const next = BigInt(h.nextOffset);
     if (next < output.ack || next > output.sent) throw new ProtocolError('invalid_output_ack');
     output.ack = next;
     return;
    }
    case 'detach':{const s=this.attached(c,h.ptyId,h.attachEpoch,true);this.detachSession(s);return;}
    case 'rename':this.deny(c);{const s=this.session(h.ptyId);s.name=h.name;this.send(c,{type:'renamed',ptyId:s.id,name:s.name},undefined,h.requestId);}return;
    case 'terminate':{
     // Stop may proceed while content is stale/locked, but only authenticated owner context.
     const s=this.sessions.get(h.ptyId);if(!s)throw new ProtocolError('pty_unknown');
     const p=this.state.ptys.find(p=>p.id===s.id)!;
     if(p.state==='running')this.apply({kind:'stop',identity:this.identity,ptyId:s.id,stopId:h.stopId});
     else if(p.stopId!==h.stopId)throw new ProtocolError('stop_conflict');
     else if(p.state==='stopping'&&!s.stopPromise&&!s.stopReceipt?.confirmed)void this.stopBackend(s,h.stopId);
     this.sendStop(c,s,h.stopId,h.requestId);return;
    }
    case 'status':{const s=this.sessions.get(h.ptyId);if(!s)throw new ProtocolError('pty_unknown');const p=this.state.ptys.find(p=>p.id===s.id);if(p?.stopId!==h.stopId)throw new ProtocolError('stop_conflict');this.sendStop(c,s,h.stopId,h.requestId);return;}
    case 'authRequest':{
     const challenge=this.prepareChallengeNow(c.context.transportId,h.purpose==='access'?{kind:'access'}:{kind:'takeover',ptyId:h.ptyId!,expectedAttachEpoch:BigInt(h.expectedAttachEpoch!)});
     this.send(c,{type:'authChallenge',challengeId:challenge.id,lockEpoch:String(challenge.binding.lockEpoch),expiresAt:String(Math.floor(challenge.expiresAt)),purpose:h.purpose,...(h.purpose==='takeover'?{ptyId:h.ptyId,expectedAttachEpoch:h.expectedAttachEpoch}:{})},undefined,h.requestId);return;
    }
    case 'authCancel':{const ch=this.state.connections.find(x=>x.connectionId===c.context.transportId)?.challenge;if(ch?.id===h.challengeId){try{this.settleNativeChallenge(ch,'cancelled');}catch{/* cancellation consumes proof */}}return;}
    case 'authSubmit':throw new ProtocolError('native_auth_required');
    default:throw new ProtocolError('unsupported_command');
   }
  }catch(error){this.send(c,{type:'error',code:error instanceof ProtocolError?error.code:'operation_failed'},undefined,h.requestId);}
 }
 private sendList(c:Connection,cursor:string|undefined,requestId:string){
  for(const [key,page]of this.listPages)if(page.expires<=this.clock())this.listPages.delete(key);
  let page:ListPage;
  if(cursor){const existing=this.listPages.get(cursor);if(!existing||existing.connection!==c.context.transportId||existing.policyVersion!==this.state.policyVersion||existing.stopGeneration!==this.state.stopGeneration)throw new ProtocolError('invalid_list_cursor');page=existing;}
  else {for(const [key,old]of this.listPages)if(old.connection===c.context.transportId)this.listPages.delete(key);const sessions=this.listFor(c);page={connection:c.context.transportId,policyVersion:this.state.policyVersion,stopGeneration:this.state.stopGeneration,expires:this.clock()+10000,sessions,bytes:Buffer.byteLength(JSON.stringify(sessions))};}
  const nextCursor=randomUUID();let count=Math.min(16,page.sessions.length);
  const common={v:1 as const,requestId,transportId:c.context.transportId,hostId:this.identity.hostId,managerEpoch:this.identity.managerEpoch,policyVersion:String(this.state.policyVersion),stopGeneration:String(this.state.stopGeneration)};
  let reply:Extract<Reply,{type:'listed'}>;
  for(;;){reply={type:'listed',sessions:page.sessions.slice(0,count),...(count<page.sessions.length?{nextCursor}:{})};try{encodeFrame({...common,...reply});break;}catch(error){if(count<=1)throw error;count--;}}
  const remaining=page.sessions.slice(count);
  if(cursor)this.listPages.delete(cursor);
  if(remaining.length){const bytes=Buffer.byteLength(JSON.stringify(remaining));let used=0;for(const cached of this.listPages.values())used+=cached.bytes;if(this.listPages.size>=128||used+bytes>4*1024*1024)throw new ProtocolError('list_cache_budget');this.listPages.set(nextCursor,{...page,sessions:remaining,bytes});}
  this.send(c,reply,undefined,requestId);
 }
 private listFor(c:Connection):SessionInfo[]{return [...this.sessions.values()].flatMap(s=>{const p=this.state.ptys.find(p=>p.id===s.id);return !p||p.state==='ended'?[]:[{ptyId:s.id,name:s.name,shell:s.backend.shell,createdAt:s.createdAt,state:p.state,occupancy:p.writer===c.context.transportId?'self':p.writer?'other':'detached',attachEpoch:String(p.attachEpoch)}];});}
 private async create(c:Connection,h:Extract<FrameHeader,{type:'create'}>){
  this.deny(c);const key=`${c.context.controllerId}:${h.requestId}`,fingerprint=JSON.stringify([h.profileId,h.cols,h.rows]);
  let record=this.creates.get(key);
  if(record){if(record.fingerprint!==fingerprint)throw new ProtocolError('create_conflict');if(record.error)throw new ProtocolError(record.error);const s=record.sessionId&&this.sessions.get(record.sessionId);if(!s||s.ended)throw new ProtocolError('created_session_ended');this.sendCreated(c,s,h.requestId);return;}
  if(!this.newSessionsAllowed)throw new ProtocolError('new_sessions_disabled');
  if(this.creates.size>=4096)throw new ProtocolError('create_budget_exhausted');
  record={fingerprint,sessionId:null};this.creates.set(key,record);
  const id=randomUUID(),revision=this.authorityRevision,creationRevision=this.creationRevision;let s:Session|undefined;
  const runtime=createHostRuntime({cols:h.cols,rows:h.rows,scrollback:this.options.scrollback},bytes=>{if(s&&!s.ended){try{void Promise.resolve(s.backend.write(bytes)).catch(()=>this.queue.run(()=>this.fence(s!.id,'query_reply_failed'),true));}catch{this.fence(s.id,'query_reply_failed');}}});
  try {
   const backend=await this.options.backend.create(h,{output:bytes=>{if(s)this.output(s,bytes);},exit:exit=>{if(s)void this.queue.run(()=>this.naturalExit(s!,exit));}});
   s={id,name:`Terminal ${this.creates.size}`,createdAt:String(Date.now()),backend,runtime,cols:h.cols,rows:h.rows,offset:'0',queued:0,warnings:0,ended:false};this.sessions.set(id,s);record.sessionId=id;
   if(revision!==this.authorityRevision||creationRevision!==this.creationRevision||!c.open||!this.newSessionsAllowed){const receipt=await backend.stop();s.stopReceipt=receipt;s.ended=receipt.confirmed;throw new ProtocolError('authority_changed_during_create');}
   this.deny(c);this.apply({kind:'registerPty',connectionId:c.context.transportId,id});await backend.activate();this.sendCreated(c,s,h.requestId);
  }catch(error){record.error=error instanceof ProtocolError?error.code:'create_failed';if(s){const p=this.state.ptys.find(p=>p.id===id);if(p?.state==='running')this.apply({kind:'stop',identity:this.identity,ptyId:id,stopId:`create-failed:${id}`});else if(!p){this.state={...this.state,ptys:[...this.state.ptys,{id,bornGeneration:this.state.stopGeneration,state:'stopping',attachEpoch:0n,writer:null,ready:false,stopId:`create-failed:${id}`}]};if(s.stopReceipt?.confirmed)this.apply({kind:'stopped',identity:this.identity,ptyId:id,stopId:`create-failed:${id}`});else if(!s.stopReceipt)void this.stopBackend(s,`create-failed:${id}`);}}runtime.dispose();if(s)s.runtime=null;throw error;}
 }
 private sendCreated(c:Connection,s:Session,requestId:string){this.send(c,{type:'created',ptyId:s.id,name:s.name,shell:s.backend.shell,cols:s.cols,rows:s.rows},undefined,requestId);}
 private async attach(c:Connection,id:string,expected:string,takeover:boolean){
  const s=this.session(id);this.apply({kind:'attach',connectionId:c.context.transportId,ptyId:id,expectedAttachEpoch:BigInt(expected),takeover});
  const p=this.state.ptys.find(p=>p.id===id)!;
  // Capture can trim host history. No attachment input may cross this barrier.
  this.clearAttachment(s);const revision=this.authorityRevision;const snapshot=await s.runtime!.snapshot();this.deny(c);if(revision!==this.authorityRevision)throw new ProtocolError('authority_changed');
  const a:Attachment={connection:c.context.transportId,epoch:p.attachEpoch,snapshotId:randomUUID(),cut:snapshot.cutOffset,ack:BigInt(snapshot.cutOffset),sent:BigInt(snapshot.cutOffset),pending:[],pendingBytes:0,lastInput:0n,lastHash:null,resizeSeq:0n,tokens:LIMITS.paste+12,refill:this.clock(),deadline:this.clock()+10000};s.attachment=a;
  const common={ptyId:id,attachEpoch:String(a.epoch),snapshotId:a.snapshotId};const bytes=Buffer.from(snapshot.json);
  this.send(c,{type:'attached',...common,cols:snapshot.cols,rows:snapshot.rows,cutOffset:a.cut,historyDropped:String(snapshot.historyDropped)});
  this.send(c,{type:'snapshotBegin',...common,cols:snapshot.cols,rows:snapshot.rows,cutOffset:a.cut,historyDropped:String(snapshot.historyDropped),engine:'6.0.0',totalBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
  for(let offset=0;offset<bytes.length;offset+=8192){if(s.attachment!==a)return;if(revision!==this.authorityRevision||this.clock()>a.deadline||ptyDenial(this.state,a.connection,id,a.epoch,this.clock(),true)){this.fence(id,'snapshot_resync_required');return;}if(!this.send(c,{type:'snapshotChunk',...common,chunkOffset:offset},bytes.subarray(offset,offset+8192)))return;if(offset%65536===0){await new Promise<void>(resolve=>setImmediate(resolve));await this.queue.checkpoint();}}
  if(s.attachment===a)this.send(c,{type:'snapshotEnd',...common});
 }
 private clearAttachment(s:Session){
  clearTimeout(s.attachment?.flushTimer);
  s.attachment=undefined;
 }
 private detachSession(s:Session){if(!s.attachment)return;this.clearAttachment(s);this.state={...this.state,ptys:this.state.ptys.map(p=>p.id===s.id?{...p,writer:null,ready:false,attachEpoch:p.attachEpoch+1n}:p)};}
 private output(s:Session,bytes:Uint8Array){
  if(s.ended)return;
  s.queued+=bytes.length;if(s.queued>=256*1024){try{s.backend.pause();}catch{this.fence(s.id,'backend_unavailable');}}
  if(s.queued>LIMITS.backlog){try{s.backend.pause();}catch{/* Report fenced output below; never kill on read backpressure. */}this.fence(s.id,'parser_backpressure');/* node-pty pause bounds future callbacks; overshoot reported, never silently drop. */}
  this.queue.runOutput(s, bytes.slice(), async owned=>{
   try{if(s.ended||!s.runtime)return;const parsed=await s.runtime!.write(owned);s.offset=parsed.nextOffset;
    if(parsed.warnings>s.warnings){s.warnings=parsed.warnings;this.fence(s.id,'parser_warning');}
    const a=s.attachment;if(!a)return;
    if(this.locallyStopped||!this.cloudAccessAllowed||this.unresolvedPriorEpoch){this.fence(s.id,'stops_pending');return;}
    const denial=ptyDenial(this.state,a.connection,s.id,a.epoch,this.clock(),true);if(denial){this.fence(s.id,denial);return;}
    if (parsed.bytes.length) {
     a.pending.push(parsed.bytes);
     a.pendingBytes += parsed.bytes.length;
    }
    const p=this.state.ptys.find(p=>p.id===s.id)!;
    if (!p.ready) {
     if (a.pendingBytes > LIMITS.backlog || this.clock() > a.deadline) this.fence(s.id,'snapshot_resync_required');
     return;
    }
    if (!a.pendingBytes) return;
    if (a.sent - a.ack + BigInt(a.pendingBytes) > BigInt(LIMITS.backlog)) {
     this.fence(s.id,'output_resync_required');
     return;
    }
    if (a.pendingBytes >= OUTPUT_FRAME_BYTES) {
     this.flushOutput(s, a);
    } else if (!a.flushTimer) {
     const timer = setTimeout(() => {
      void this.queue.run(() => {
       if (a.flushTimer === timer) this.flushOutput(s, a);
      });
     }, OUTPUT_FLUSH_MS);
     a.flushTimer = timer;
    }
   }catch{this.fence(s.id,'parser_failed');}finally{s.queued-=owned.length;if(s.queued<65536&&!s.ended){try{s.backend.resume();}catch{this.fence(s.id,'backend_unavailable');}}}
  });
 }
 private flushOutput(s:Session,a:Attachment):boolean {
  if (s.attachment !== a) return false;
  clearTimeout(a.flushTimer);
  a.flushTimer = undefined;
  if (!a.pendingBytes) return true;
  const denial = this.locallyStopped || !this.cloudAccessAllowed || this.unresolvedPriorEpoch
   ? 'stops_pending'
   : ptyDenial(this.state, a.connection, s.id, a.epoch, this.clock(), true);
  if (denial) { this.fence(s.id, denial); return false; }
  const c=this.connections.get(a.connection);if(!c)return false;
  if (a.sent - a.ack + BigInt(a.pendingBytes) > BigInt(LIMITS.backlog)) {
   this.fence(s.id, 'output_resync_required');
   return false;
  }
  const bytes = a.pending.length === 1 ? a.pending[0]! : Buffer.concat(a.pending, a.pendingBytes);
  a.pending = [];
  a.pendingBytes = 0;
  for (let offset = 0; offset < bytes.length; offset += OUTPUT_FRAME_BYTES) {
   const chunk = bytes.subarray(offset, offset + OUTPUT_FRAME_BYTES);
   const before = a.sent;
   a.sent += BigInt(chunk.length);
   if (!this.send(c, {type:'output', ptyId:s.id, attachEpoch:String(a.epoch), offset:String(before)}, chunk)) return false;
  }
  return true;
 }
 private naturalExit(s:Session,exit:Exit){if(s.ended)return;const a=s.attachment,c=a&&this.connections.get(a.connection);
  if(a&&c&&!this.locallyStopped&&this.cloudAccessAllowed&&!this.unresolvedPriorEpoch&&!ptyDenial(this.state,a.connection,s.id,a.epoch,this.clock(),true)){
   // Snapshot output is already queued on its ordered channel. Flush parsed
   // deltas even before snapshotApplied: the viewer's exit barrier restores
   // that snapshot and drains its contiguous tail before displaying ended.
   if (this.flushOutput(s, a) && c.open) {
    const complete = exit.outputComplete !== false && String(a.sent) === s.offset;
    if (!complete) this.send(c,{type:'error',code:'final_output_unconfirmed'});
    const published = this.send(c,{type:'exited',ptyId:s.id,attachEpoch:String(a.epoch),nextOffset:s.offset,exitCode:exit.exitCode,signal:exit.signal});
    if (complete && published) {
     // Acknowledge the already-sent snapshot and tail after exit without
     // retaining terminal contents or restoring a writable attachment.
     c.finalOutput.set(s.id, {
      epoch:a.epoch, ack:a.ack, sent:a.sent, snapshotId:a.snapshotId,
      cut:a.cut, deadline:a.deadline, lockEpoch:this.state.lockEpoch,
     });
    }
   }
  }
  // Current viewer keeps its own final picture; manager never serves ended history.
  s.ended=true;this.clearAttachment(s);s.runtime?.dispose();s.runtime=null;const p=this.state.ptys.find(p=>p.id===s.id);if(p?.state==='running')this.apply({kind:'stop',identity:this.identity,ptyId:s.id,stopId:`natural:${s.id}`});
 }
 private stopBackend(s:Session,stopId:string):Promise<void>{
  if(s.stopPromise)return s.stopPromise;
  this.clearAttachment(s);
  s.stopPromise=s.backend.stop().then(receipt=>this.queue.run(()=>{s.stopReceipt=receipt;if(receipt.confirmed){s.ended=true;s.runtime?.dispose();s.runtime=null;this.apply({kind:'stopped',identity:this.identity,ptyId:s.id,stopId});this.completeBarrier();}})).catch(()=>{s.stopReceipt={confirmed:false,reason:'backend_failed',elapsedMs:0};}).finally(()=>{s.stopPromise=undefined;});return s.stopPromise;
 }
 private completeBarrier(){if(!this.unresolvedPriorEpoch&&this.state.appliedStopGeneration!==this.state.stopGeneration&&!this.state.ptys.some(p=>p.bornGeneration<this.state.stopGeneration&&p.state!=='ended'))this.apply({kind:'stopBarrier',identity:this.identity,generation:this.state.stopGeneration});}
 private sendStop(c:Connection,s:Session,stopId:string,requestId:string){this.send(c,{type:'stopStatus',ptyId:s.id,stopId,status:s.stopReceipt?(s.stopReceipt.confirmed?'terminated':'unknown'):'stopping'},undefined,requestId);}
 private prepareChallengeNow(connectionId:string,purpose:Purpose):Challenge {const now=this.clock(),connection=this.connections.get(connectionId);if(!connection)throw new ProtocolError('connection_closed');this.authAttempts=this.authAttempts.filter(t=>now-t<60000);const attempts=(this.controllerAuthAttempts.get(connection.context.controllerId)??[]).filter(t=>now-t<60000);if(attempts.length>=5||this.authAttempts.length>=20)throw new ProtocolError('auth_rate_limited');this.authAttempts.push(now);attempts.push(now);this.controllerAuthAttempts.set(connection.context.controllerId,attempts);this.apply({kind:'challenge',connectionId,id:randomUUID(),purpose});return this.state.connections.find(c=>c.connectionId===connectionId)!.challenge!;}
 /** Native verifier receives this exact binding; results are never accepted from remote wire. */
 prepareChallenge(connectionId:string,purpose:Purpose):Promise<Challenge>{return this.queue.run(()=>this.prepareChallengeNow(connectionId,purpose));}
 resolveNativeChallenge(connectionId:string,challengeId:string,outcome:'success'|'invalid'|'cancelled'|'unsupported'):Promise<void>{return this.queue.run(()=>{const c=this.state.connections.find(c=>c.active&&c.connectionId===connectionId);if(!c?.challenge||c.challenge.id!==challengeId)throw new ProtocolError('stale_challenge');this.settleNativeChallenge(c.challenge,outcome);},true);}
 nativeAuthResult(challenge:Challenge,outcome:'success'|'invalid'|'cancelled'|'unsupported'):Promise<void>{return this.queue.run(()=>this.settleNativeChallenge(challenge,outcome),true);}
 private settleNativeChallenge(challenge:Challenge,outcome:'success'|'invalid'|'cancelled'|'unsupported'){
  const c=this.connections.get(challenge.binding.connectionId);
  try{this.apply({kind:'authResult',challenge,outcome});if(c)this.send(c,{type:'authResult',challengeId:challenge.id,outcome});}
  catch(error){if(c)this.send(c,{type:'authResult',challengeId:challenge.id,outcome:error instanceof ProtocolError&&error.code.startsWith('verification_')?outcome:'expired'});throw error;}
 }
 /** Local account-scoped metadata only, admitted by the private supervisor peer. */
 localList(cursor?:string):Promise<{sessions:SessionInfo[];nextCursor?:string}>{return this.queue.run(()=>{
  let all:SessionInfo[];
  if(cursor){if(!this.localPage||this.localPage.cursor!==cursor||this.localPage.expires<=this.clock())throw new ProtocolError('invalid_list_cursor');all=this.localPage.sessions;}
  else all=[...this.sessions.values()].flatMap(s=>{const p=this.state.ptys.find(p=>p.id===s.id);return !p||p.state==='ended'?[]:[{ptyId:s.id,name:s.name,shell:s.backend.shell,createdAt:s.createdAt,state:p.state,occupancy:p.writer?'other' as const:'detached' as const,attachEpoch:String(p.attachEpoch)}];});
  const sessions=all.slice(0,16),remaining=all.slice(16);this.localPage=remaining.length?{cursor:randomUUID(),expires:this.clock()+10000,sessions:remaining}:undefined;
  return {sessions,...(this.localPage?{nextCursor:this.localPage.cursor}:{})};
 });}
 localStop(ptyId:string,stopId:string):Promise<StopReceipt>{return this.queue.run(()=>{
  const s=this.sessions.get(ptyId),p=this.state.ptys.find(p=>p.id===ptyId);if(!s||!p)throw new ProtocolError('pty_unknown');
  if(p.state==='running')this.apply({kind:'stop',identity:this.identity,ptyId,stopId});
  else if(p.stopId!==stopId)throw new ProtocolError('stop_conflict');
  else if(p.state==='stopping'&&!s.stopPromise&&!s.stopReceipt?.confirmed)void this.stopBackend(s,stopId);
  return s;
 },true).then(async s=>{await s.stopPromise;return s.stopReceipt??{confirmed:false,reason:'stop_unconfirmed',elapsedMs:0};});}
 private beginLocalStop() {
  this.locallyStopped = true;
  this.authorityRevision++;
 }
 /** Check for live or unconfirmed jobs and close admission in the same decision. */
 stopIfIdle(): Promise<boolean> {
  return this.queue.run(() => {
   if ([...this.sessions.values()].some(session => !session.stopReceipt?.confirmed)) return false;
   this.beginLocalStop();
   for (const connection of this.connections.values()) this.disconnect(connection);
   return true;
  }, true);
 }
 /** Local confirmed disable/quit/account-stop: stop only this manager's owner. */
 async stopAll():Promise<StopReceipt[]> {
  this.beginLocalStop();
  await this.queue.run(()=>{for(const c of this.connections.values())this.disconnect(c);for(const s of this.sessions.values()){const p=this.state.ptys.find(p=>p.id===s.id);if(p?.state==='running')this.apply({kind:'stop',identity:this.identity,ptyId:s.id,stopId:`local:${s.id}`});else if(p?.state==='stopping'&&!s.stopPromise&&!s.stopReceipt?.confirmed)void this.stopBackend(s,p.stopId!);}},true);
  await Promise.all([...this.sessions.values()].map(s=>s.stopPromise));return [...this.sessions.values()].map(s=>s.stopReceipt??{confirmed:false,reason:'stop_unconfirmed',elapsedMs:0});
 }
}
