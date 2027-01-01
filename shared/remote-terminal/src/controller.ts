import { CHANNELS, LIMITS, ProtocolError, addOffset, assertContext, assertDirection, decodeFrame, encodeFrame, type Attachment, type AuthenticatedContext, type Channel, type Common, type Frame, type FrameHeader, type SessionInfo } from './protocol.js';
import { AttachmentBarrier, SnapshotAssembler } from './restoration.js';

type Command<T> = T extends unknown ? Omit<T, keyof Common> : never;
type Exit = Extract<FrameHeader, {type:'exited'}>;
const FINAL_OUTPUT_TIMEOUT_MS = 5000;
const OUTPUT_ACK_DELAY_MS = 16;
const OUTPUT_ACK_BYTES = 64 * 1024;
export interface ControllerViewer {
  write(bytes: Uint8Array): Promise<void>;
  resize?(cols:number,rows:number): Promise<void>;
  setInputEnabled(enabled: boolean): void;
  dispose(): void;
  publish?(): void;
}
export interface ControllerOptions {
  /** Context comes from the native admission result. No ticket or password crosses this API. */
  context: AuthenticatedContext;
  send(bytes: Uint8Array, channel: Channel): boolean;
  restore(json: string, input: (bytes: Uint8Array) => void): Promise<ControllerViewer>;
  digest(bytes: Uint8Array): Promise<string>;
  changed(state: ControllerState): void;
  challenge(header: Extract<FrameHeader, {type:'authChallenge'}>): void;
  id(): string;
  pendingCreate?: {id:string;cols:number;rows:number};
  autoCreate?: boolean;
}
export interface ControllerState {
  status: 'listing'|'list'|'creating'|'restoring'|'ready'|'suspended'|'disconnected'|'exited'|'failed';
  sessions: readonly SessionInfo[];
  selected: string | null;
  reason: string | null;
  historyDropped: string;
}
/** Per-page controller. Native code owns reconnect/tickets/secure password UI. */
export class TerminalController {
  private readonly context: AuthenticatedContext;
  private state: ControllerState = {status:'listing',sessions:[],selected:null,reason:null,historyDropped:'0'};
  private live = true;
  private generation = 0;
  private viewer?: ControllerViewer;
  private barrier?: AttachmentBarrier;
  private assembler?: SnapshotAssembler;
  private early: Frame[] = [];
  private earlyBytes = 0;
  private pendingBytes = 0;
  private pendingCount = 0;
  private tail: Promise<void> = Promise.resolve();
  private listRequest?: string;
  private listPages:SessionInfo[]=[];
  private listCursors=new Set<string>();
  private createRequest?: {id:string;cols:number;rows:number};
  private pendingAttach?: string;
  private autoAttach?: string;
  private detachedSessions = new Set<string>();
  private takeover?: SessionInfo;
  private activeChallenge?: string;
  private requestedInitialList = false;
  private autoCreate = true;
  private lastSize?: {cols:number;rows:number};
  private inputPending=false;
  private lastInputSeq='0';
  private pendingExit?: Exit;
  private exitTimer?: ReturnType<typeof setTimeout>;
  private snapshotRestored=false;
  private completedExit?: Exit;
  private outputAck?: { barrier: AttachmentBarrier; bytes: number; timer: ReturnType<typeof setTimeout> };
  private finalOutputUnconfirmed=false;
  constructor(private readonly options: ControllerOptions) { this.context = Object.freeze({...options.context});this.createRequest=options.pendingCreate?{...options.pendingCreate}:undefined;this.autoCreate=options.autoCreate??true; }
  get current(): ControllerState { return {...this.state,sessions:this.state.sessions.map(s=>({...s}))}; }
  get pendingCreation(): {id:string;cols:number;rows:number}|undefined {return this.createRequest?{...this.createRequest}:undefined;}
  get autoCreationAvailable(): boolean {return this.autoCreate;}
  private update(patch: Partial<ControllerState>): void { this.state={...this.state,...patch}; this.options.changed(this.current); }
  private send(command: Command<FrameHeader>, payload?: Uint8Array, requestId = this.options.id()): string {
    if (!this.live) throw new ProtocolError('controller_closed');
    const {hostId,transportId,managerEpoch,policyVersion,stopGeneration}=this.context;
    const header={v:1,requestId,hostId,transportId,managerEpoch,policyVersion,stopGeneration,...command} as FrameHeader;
    const channel=['snapshotBegin','snapshotChunk','snapshotEnd','output'].includes(header.type)?CHANNELS.output:CHANNELS.control;
    if (!this.options.send(encodeFrame(header,payload),channel)) { this.disconnect('delivery_unknown'); throw new ProtocolError('delivery_unknown'); }
    return requestId;
  }
  start(): void { if(this.requestedInitialList)return; this.requestedInitialList=true; this.list(); }
  list(): void { this.listPages=[];this.listCursors.clear();this.listRequest=this.options.id(); this.update({status:'listing',reason:null}); this.send({type:'list'},undefined,this.listRequest); }
  create(cols=80,rows=24): void {
    // Retain the original operation ID after an uncertain reply; never silently duplicate creation.
    this.createRequest??={id:this.options.id(),cols,rows};
    this.update({status:'creating',reason:null});
    this.send({type:'create',profileId:'default',cols:this.createRequest.cols,rows:this.createRequest.rows},undefined,this.createRequest.id);
  }
  attach(session: SessionInfo): void {
    if(session.occupancy==='other')throw new ProtocolError('explicit_takeover_required');
    if(this.detachedSessions.has(session.ptyId)||this.autoAttach){
      // Detach advances the host's epoch. Resolve the selected PTY from a fresh list.
      this.autoAttach=session.ptyId;
      this.viewer?.setInputEnabled(false);
      this.list();return;
    }
    this.beginAttach(session,false);
  }
  /** Call only after the explicit takeover confirmation. Native challenge collects the password. */
  requestTakeover(session: SessionInfo): void {
    this.autoAttach=undefined;
    this.takeover={...session}; this.send({type:'authRequest',purpose:'takeover',ptyId:session.ptyId,expectedAttachEpoch:session.attachEpoch});
  }
  requestAccess(): void { this.send({type:'authRequest',purpose:'access'}); }
  private beginAttach(session: SessionInfo,takeover:boolean): void {
    const current=this.barrier?.attachment;
    if(!takeover&&session.occupancy==='self'&&current?.ptyId===session.ptyId&&current.attachEpoch===session.attachEpoch){this.ready();return;}
    this.detach(); this.pendingAttach=session.ptyId;
    this.update({status:'restoring',selected:session.ptyId,reason:null});
    this.send({type:takeover?'takeover':'attach',ptyId:session.ptyId,expectedAttachEpoch:session.attachEpoch});
  }
  private fence(): void {
    this.clearOutputAck();
    if(this.exitTimer!==undefined)clearTimeout(this.exitTimer);
    this.exitTimer=undefined;this.pendingExit=undefined;this.completedExit=undefined;this.finalOutputUnconfirmed=false;this.snapshotRestored=false;
    this.generation++; this.barrier?.close(); this.viewer?.setInputEnabled(false); this.assembler?.reset();
    this.barrier=undefined; this.assembler=undefined; this.pendingAttach=undefined; this.early=[]; this.earlyBytes=0;this.lastSize=undefined;
    this.listRequest=undefined;this.listPages=[];this.listCursors.clear();this.autoAttach=undefined;this.activeChallenge=undefined;
  }
  detach(): void {
    const attachment=this.barrier?.attachment;
    this.fence();
    if(attachment&&this.live){
      this.detachedSessions.add(attachment.ptyId);
      this.send({type:'detach',...attachment});
    }
    this.viewer?.dispose(); this.viewer=undefined; this.update({selected:null});
  }
  disconnect(reason='connection_lost'): void {
    if(this.pendingExit||this.finalOutputUnconfirmed)reason='final_output_unconfirmed';
    else if(this.inputPending&&reason==='connection_lost')reason='input_delivery_unknown';
    this.live=false;this.fence();this.update({status:'disconnected',reason});
  }
  dispose(): void { this.live=false;this.fence();this.viewer?.dispose();this.viewer=undefined;this.takeover=undefined;this.createRequest=undefined;this.update({sessions:[],selected:null,status:'disconnected'}); }
  rename(ptyId:string,name:string): void { this.send({type:'rename',ptyId,name}); }
  /** Native owner persists stop intent before calling this; returned ID can be polled. */
  terminate(ptyId:string,stopId:string): void { this.send({type:'terminate',ptyId,stopId}); }
  stopStatus(ptyId:string,stopId:string): void { this.send({type:'status',ptyId,stopId}); }
  resize(cols:number,rows:number): void {
    if(this.pendingExit||this.autoAttach||!this.barrier?.canInput)return;
    if(this.lastSize?.cols===cols&&this.lastSize.rows===rows)return;
    this.lastSize={cols,rows};
    this.send({type:'resize',...this.barrier.attachment,resizeSeq:this.barrier.nextResizeSeq(),cols,rows});
  }
  input(bytes:Uint8Array): void {
    if(this.pendingExit||this.autoAttach||!this.barrier?.canInput||!this.live)throw new ProtocolError('input_gate_closed');
    // The caller confirms a whole paste once; each piece is sent once and never retained for reconnect.
    if(!bytes.length||bytes.length>LIMITS.paste+12)throw new ProtocolError('input_size');
    for(let offset=0;offset<bytes.length;offset+=LIMITS.input){
      const b=this.barrier;if(this.pendingExit||!b?.canInput)throw new ProtocolError('input_gate_closed');
      this.inputPending=true;
      this.lastInputSeq=b.nextInputSeq();
      this.send({type:'input',...b.attachment,inputSeq:this.lastInputSeq},bytes.subarray(offset,offset+LIMITS.input));
    }
  }
  receive(bytes:Uint8Array,channel:Channel): Promise<void> {
    if(!this.live)return Promise.resolve();
    if(this.pendingCount>=4096||this.pendingBytes+bytes.length>LIMITS.snapshot+LIMITS.backlog){this.disconnect('receive_backpressure');return Promise.reject(new ProtocolError('receive_backpressure'));}
    let frame:Frame;
    try{frame=decodeFrame(bytes,channel);assertContext(frame.header,this.context);assertDirection(frame.header,'host');}
    catch(error){this.disconnect('invalid_host_frame');return Promise.reject(error);}
    const h=frame.header;
    // An incomplete final-output result is sticky until an explicit new attachment.
    // In particular, the host may send error(final_output_unconfirmed) then exited.
    if(this.finalOutputUnconfirmed&&['attached','snapshotBegin','snapshotChunk','snapshotEnd','output','ready','exited'].includes(h.type))return Promise.resolve();
    try{if(this.ignoreCompletedFrame(h))return Promise.resolve();}catch(error){return Promise.reject(error);}
    // Security fences discard queued work immediately. An exit only closes INPUT:
    // its final output can still be in flight on the independently ordered channel.
    if(h.type==='accessSuspended'||h.type==='error'){
      this.fence();
      if(h.type==='error'&&h.code==='final_output_unconfirmed')this.finalOutputUnconfirmed=true;
    }
    if(h.type==='exited'){
      try {if(!this.beginExit(h))return Promise.resolve();}
      catch(error){this.failFinalOutput();return Promise.reject(error);}
    }
    const generation=this.generation;
    this.pendingBytes+=bytes.length;this.pendingCount++;
    const work=this.tail.then(async()=>{
      if(!this.live)return;
      if(generation!==this.generation){this.ignoreCompletedFrame(h);return;}
      await this.handle(frame);
    });
    this.tail=work.catch(()=>{if(this.live&&generation===this.generation){
      if(this.pendingExit)this.failFinalOutput();
      else {this.fence();this.update({status:'failed',reason:'restore_or_protocol_failed'});}
    }}).finally(()=>{this.pendingBytes-=bytes.length;this.pendingCount--;});
    return work;
  }
  private sameExit(a:Exit,b:Exit): boolean {return a.ptyId===b.ptyId&&a.attachEpoch===b.attachEpoch&&a.nextOffset===b.nextOffset&&a.exitCode===b.exitCode&&a.signal===b.signal;}
  private ignoreCompletedFrame(h:FrameHeader): boolean {
    const exit=this.completedExit;
    if(!exit||!('ptyId' in h)||!('attachEpoch' in h)||h.ptyId!==exit.ptyId||h.attachEpoch!==exit.attachEpoch)return false;
    if(h.type==='output'||(h.type==='ready'&&BigInt(h.nextOffset)>BigInt(exit.nextOffset))||(h.type==='exited'&&!this.sameExit(h,exit))){
      this.failFinalOutput();throw new ProtocolError('final_output_unconfirmed');
    }
    return true;
  }
  private beginExit(exit:Exit): boolean {
    if(exit.ptyId!==this.state.selected||(!this.barrier&&this.pendingAttach!==exit.ptyId))return false;
    if(this.pendingExit){if(!this.sameExit(exit,this.pendingExit))throw new ProtocolError('final_output_unconfirmed');return true;}
    this.barrier?.assert(exit);
    this.pendingExit=exit;
    this.assertExitBoundary();
    this.viewer?.setInputEnabled(false);
    this.update({status:'restoring',reason:'final_output_pending'});
    const generation=this.generation;
    this.exitTimer=setTimeout(()=>{if(this.live&&generation===this.generation&&this.pendingExit===exit)this.failFinalOutput();},FINAL_OUTPUT_TIMEOUT_MS);
    return true;
  }
  private assertExitBoundary(): void {
    if(!this.pendingExit||!this.barrier)return;
    this.barrier.assert(this.pendingExit);
    const remaining=BigInt(this.pendingExit.nextOffset)-BigInt(this.barrier.acknowledgedOffset);
    if(remaining<0n||remaining>BigInt(LIMITS.backlog))throw new ProtocolError('final_output_unconfirmed');
  }
  private failFinalOutput(): void {this.fence();this.finalOutputUnconfirmed=true;this.update({status:'failed',reason:'final_output_unconfirmed'});}
  private finishExit(): void {
    if(!this.pendingExit)return;
    this.assertExitBoundary();
    this.viewer?.setInputEnabled(false);
    if(!this.snapshotRestored||!this.barrier||this.barrier.acknowledgedOffset!==this.pendingExit.nextOffset)return;
    const exit=this.pendingExit;
    this.flushOutputAck();
    this.fence();this.completedExit=exit;
    this.update({status:'exited',reason:null});
  }
  private async handle(frame:Frame): Promise<void> {
    const h=frame.header;
    switch(h.type){
      case 'listed': {
        if(h.requestId!==this.listRequest)return;
        if(this.listPages.length+h.sessions.length>4096)throw new ProtocolError('list_backpressure');
        const known=new Set(this.listPages.map(s=>s.ptyId));for(const session of h.sessions){if(known.has(session.ptyId))throw new ProtocolError('duplicate_session');known.add(session.ptyId);}
        this.listPages.push(...h.sessions);
        if(h.nextCursor){if(this.listCursors.has(h.nextCursor)||this.listCursors.size>=4096)throw new ProtocolError('list_cursor_loop');this.listCursors.add(h.nextCursor);this.listRequest=this.options.id();this.send({type:'list',cursor:h.nextCursor},undefined,this.listRequest);return;}
        const sessions=this.listPages;this.listPages=[];this.listCursors.clear();
        this.listRequest=undefined;this.detachedSessions.clear();
        const requested=this.autoAttach;this.autoAttach=undefined;
        this.update({sessions,status:'list',reason:null});
        if(this.createRequest){this.autoCreate=false;this.create();return;}
        if(requested){
          const target=sessions.find(s=>s.ptyId===requested);
          if(!target||target.state!=='running')this.update({reason:'pty_not_running'});
          else if(target.occupancy==='other')this.update({reason:'explicit_takeover_required'});
          else this.beginAttach(target,false);
          return;
        }
        if(!sessions.length&&this.autoCreate){this.autoCreate=false;this.create();}
        else this.autoCreate=false;
        return;
      }
      case 'created': {
        if(h.requestId!==this.createRequest?.id)return;
        this.createRequest=undefined;
        // A new session starts unattached at epoch zero; list provides the authoritative epoch.
        this.autoAttach=h.ptyId;this.autoCreate=false;this.list();return;
      }
      case 'attached': {
        if(h.ptyId!==this.pendingAttach)throw new ProtocolError('unexpected_attachment');
        const attachment:Attachment={ptyId:h.ptyId,attachEpoch:h.attachEpoch};
        this.clearOutputAck();
        this.barrier=new AttachmentBarrier(this.context,attachment,h.snapshotId,h.cutOffset);
        this.barrier.setPolicyCurrent(true);this.assembler=new SnapshotAssembler(this.context,attachment);
        this.assertExitBoundary();
        this.update({historyDropped:h.historyDropped,sessions:this.state.sessions.map(s=>s.ptyId===h.ptyId?{...s,occupancy:'self',attachEpoch:h.attachEpoch}:s)});
        const early=this.early;this.early=[];this.earlyBytes=0;
        const generation=this.generation;
        for(const item of early){
          if(generation!==this.generation){this.ignoreCompletedFrame(item.header);continue;}
          await this.handle(item);
        }return;
      }
      case 'snapshotBegin': case 'snapshotChunk': case 'snapshotEnd': case 'output': case 'ready': {
        if(!this.barrier){
          if(!this.pendingAttach||h.ptyId!==this.pendingAttach)throw new ProtocolError('unexpected_output');
          this.earlyBytes+=frame.payload.length+1024;
          if(this.earlyBytes>LIMITS.snapshot+LIMITS.backlog||this.early.length>=4096)throw new ProtocolError('early_output_backpressure');
          this.early.push(frame);return;
        }
        const b=this.barrier;b.assert(h);
        if(h.type==='ready'){
          if(this.pendingExit&&BigInt(h.nextOffset)>BigInt(this.pendingExit.nextOffset))throw new ProtocolError('final_output_unconfirmed');
          b.receiveReady(h);this.ready();return;
        }
        if(h.type==='output'){
          if(!this.viewer)throw new ProtocolError('output_before_snapshot');
          if(h.offset!==b.acknowledgedOffset)throw new ProtocolError('output_gap');
          const endOffset=addOffset(h.offset,frame.payload.length);
          if(this.pendingExit&&BigInt(endOffset)>BigInt(this.pendingExit.nextOffset))throw new ProtocolError('final_output_unconfirmed');
          const gen=this.generation;await this.viewer.write(frame.payload);
          if(gen!==this.generation||!this.live)return;
          // The exit may have arrived during the asynchronous parser callback.
          if(this.pendingExit&&BigInt(endOffset)>BigInt(this.pendingExit.nextOffset))throw new ProtocolError('final_output_unconfirmed');
          b.outputApplied(h,frame.payload.length);
          this.queueOutputAck(b,frame.payload.length);this.ready();return;
        }
        const assembler=this.assembler;if(!assembler)throw new ProtocolError('snapshot_order');
        assembler.accept(frame);
        if(h.type==='snapshotEnd'){
          const gen=this.generation;
          const verified=await assembler.finishVerified(this.options.digest);
          if(gen!==this.generation||!this.live)return;
          if(verified.begin.snapshotId!==b.snapshotId||verified.begin.cutOffset!==b.cutOffset)throw new ProtocolError('snapshot_mismatch');
          const json=new TextDecoder('utf-8',{fatal:true}).decode(verified.bytes);
          const fresh=await this.options.restore(json,bytes=>{if(gen!==this.generation||!this.live)throw new ProtocolError('input_gate_closed');this.input(bytes);});
          if(gen!==this.generation||!this.live){fresh.dispose();return;}
          try{fresh.publish?.();}catch(error){fresh.dispose();throw error;}this.viewer?.dispose();this.viewer=fresh;
          b.snapshotApplied(b.snapshotId,b.cutOffset);
          this.snapshotRestored=true;
          this.send({type:'snapshotApplied',...b.attachment,snapshotId:b.snapshotId,cutOffset:b.cutOffset});this.ready();
        }
        return;
      }
      case 'authChallenge':this.activeChallenge=h.challengeId;this.options.challenge(h);return;
      case 'authResult':
        if(h.challengeId!==this.activeChallenge)return;
        this.activeChallenge=undefined;
        if(h.outcome==='success'){const takeover=this.takeover;this.takeover=undefined;if(takeover)this.beginAttach(takeover,true);else this.list();}
        else {this.takeover=undefined;this.update({reason:`auth_${h.outcome}`});}return;
      case 'accessSuspended':this.update({status:'suspended',reason:h.reason});return;
      case 'renamed':this.update({sessions:this.state.sessions.map(s=>s.ptyId===h.ptyId?{...s,name:h.name}:s)});return;
      case 'inputAccepted':this.barrier?.assert(h);if(h.inputSeq===this.lastInputSeq)this.inputPending=false;return;
      case 'sizeApplied':this.barrier?.assert(h);await this.viewer?.resize?.(h.cols,h.rows);return;
      case 'exited':this.finishExit();return;
      case 'error':
        if(h.requestId===this.createRequest?.id&&['created_session_ended','create_failed','create_budget_exhausted'].includes(h.code)){this.createRequest=undefined;this.autoCreate=false;}
        this.viewer?.setInputEnabled(false);this.update({status:'failed',reason:h.code});return;
      case 'stopStatus':if(!this.pendingExit&&!this.finalOutputUnconfirmed)this.update({reason:`stop_${h.status}`});return;
      default:return;
    }
  }
  // The acknowledgement is a cumulative renderer offset. Bound both the time
  // and the bytes it can lag before opening more space in the host's window.
  private queueOutputAck(barrier: AttachmentBarrier, bytes: number): void {
    if (this.outputAck) {
      this.outputAck.bytes += bytes;
    } else {
      const timer = setTimeout(() => {
        if (this.outputAck?.timer !== timer) return;
        try { this.flushOutputAck(); }
        catch { if (this.live) this.disconnect('delivery_unknown'); }
      }, OUTPUT_ACK_DELAY_MS);
      this.outputAck = { barrier, bytes, timer };
    }
    if (this.outputAck.bytes >= OUTPUT_ACK_BYTES) this.flushOutputAck();
  }
  private clearOutputAck(): void {
    if (this.outputAck) clearTimeout(this.outputAck.timer);
    this.outputAck = undefined;
  }
  private flushOutputAck(): void {
    const barrier = this.outputAck?.barrier;
    this.clearOutputAck();
    if (!this.live || !barrier || this.barrier !== barrier) return;
    this.send({ type: 'outputAck', ...barrier.attachment, nextOffset: barrier.acknowledgedOffset });
  }
  private ready(): void {
    if(this.pendingExit){this.finishExit();return;}
    const enabled = this.live && !this.autoAttach && !this.finalOutputUnconfirmed && !!this.barrier?.canInput;
    this.viewer?.setInputEnabled(enabled);
    if (enabled && (this.state.status !== 'ready' || this.state.reason !== null)) {
      this.update({status:'ready',reason:null});
    }
  }
}
