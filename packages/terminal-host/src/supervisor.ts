import {TerminalSessionManager,type ConnectionHandle} from './manager.js';
import {CHANNELS,type AuthenticatedContext,type Channel,uint64} from '@nexting/remote-terminal';
const object=(v:unknown):Record<string,unknown>=>{if(!v||typeof v!=='object'||Array.isArray(v))throw Error('invalid_request');return v as Record<string,unknown>;};
const id=(v:unknown):string=>{if(typeof v!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v))throw Error('invalid_id');return v;};
const timestamp=(v:unknown):number=>{if(typeof v!=='number'||!Number.isFinite(v)||v<0)throw Error('invalid_timestamp');return v;};
const exact=(v:Record<string,unknown>,keys:string[])=>{if(Object.keys(v).sort().join()!==keys.sort().join())throw Error('invalid_fields');};
export class SupervisorEndpoint {
 private peers=new Map<string,ConnectionHandle>();
 constructor(readonly manager:TerminalSessionManager){}
 async request(raw:unknown,send:(response:unknown)=>boolean,receivedAt=this.manager.monotonicNow()):Promise<void>{
  const r=object(raw),requestId=id(r.requestId),kind=id(r.kind);
  try{switch(kind){
   case 'identity':exact(r,['requestId','kind']);send({requestId,identity:this.manager.identity});return;
   case 'policy':{
    exact(r,['requestId','kind','version','stopGeneration','enabled','newSessionsAllowed','sourceAgeMs','pendingStops']);if(typeof r.enabled!=='boolean'||typeof r.newSessionsAllowed!=='boolean'||!Array.isArray(r.pendingStops)||r.pendingStops.length>4096)throw Error('invalid_policy');
    const pendingStops=r.pendingStops.map(value=>{const i=object(value);exact(i,['stopId','managerEpoch','ptyId','stopGeneration']);return {stopId:id(i.stopId),managerEpoch:i.managerEpoch===null?null:id(i.managerEpoch),ptyId:i.ptyId===null?null:id(i.ptyId),stopGeneration:uint64(i.stopGeneration)};});
    await this.manager.applyPolicyReceipt({version:uint64(r.version),stopGeneration:uint64(r.stopGeneration),enabled:r.enabled,newSessionsAllowed:r.newSessionsAllowed,confirmedAt:receivedAt-timestamp(r.sourceAgeMs),pendingStops});send({requestId,ok:true,stopReceipts:this.manager.stopIntentReceipts()});return;
   }
   case 'osObservation':exact(r,['requestId','kind','osOwner','osSession','available','lock','transition','revision','sourceAgeMs']);if(typeof r.available!=='boolean'||typeof r.transition!=='boolean'||!['locked','unlocked','unknown'].includes(String(r.lock)))throw Error('invalid_os_observation');await this.manager.trustedUpdate({kind:'osObservation',osOwner:id(r.osOwner),osSession:id(r.osSession),available:r.available,lock:r.lock as 'locked'|'unlocked'|'unknown',transition:r.transition,revision:BigInt(uint64(r.revision)),observedAt:receivedAt-timestamp(r.sourceAgeMs)});break;
   case 'connect':{
    exact(r,['requestId','kind','context']);const c=object(r.context);exact(c,['accountId','controllerId','hostId','transportId','managerEpoch','scope','policyVersion','stopGeneration']);if(c.scope!=='terminal')throw Error('invalid_scope');
    const context:AuthenticatedContext={accountId:id(c.accountId),controllerId:id(c.controllerId),hostId:id(c.hostId),transportId:id(c.transportId),managerEpoch:id(c.managerEpoch),scope:'terminal',policyVersion:uint64(c.policyVersion),stopGeneration:uint64(c.stopGeneration)};
    if(this.peers.has(context.transportId))throw Error('connection_id_used');
    const peer=await this.manager.connect(context,(bytes,channel)=>send({kind:'frame',transportId:context.transportId,channel,bytes:Buffer.from(bytes).toString('base64')}));this.peers.set(context.transportId,peer);break;
   }
   case 'frame':{
    exact(r,['requestId','kind','transportId','channel','bytes']);if(r.channel!==CHANNELS.control&&r.channel!==CHANNELS.output)throw Error('invalid_channel');if(typeof r.bytes!=='string'||r.bytes.length>24000||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(r.bytes))throw Error('invalid_frame');const p=this.peers.get(id(r.transportId));if(!p)throw Error('unknown_peer');await p.receive(Buffer.from(r.bytes,'base64'),r.channel as Channel);break;
   }
   case 'disconnect':{exact(r,['requestId','kind','transportId']);const transport=id(r.transportId);await this.peers.get(transport)?.disconnect();this.peers.delete(transport);break;}
   case 'nativeAuthResult':exact(r,['requestId','kind','transportId','challengeId','outcome']);if(!['success','invalid','cancelled','unsupported'].includes(String(r.outcome)))throw Error('invalid_outcome');await this.manager.resolveNativeChallenge(id(r.transportId),id(r.challengeId),r.outcome as 'success'|'invalid'|'cancelled'|'unsupported');break;
   case 'localList':exact(r,['requestId','kind',...(Object.hasOwn(r,'cursor')?['cursor']:[])]);send({requestId,...await this.manager.localList(r.cursor===undefined?undefined:id(r.cursor))});return;
   case 'localStop':exact(r,['requestId','kind','ptyId','stopId']);{const ptyId=id(r.ptyId),stopId=id(r.stopId);send({requestId,ptyId,stopId,...await this.manager.localStop(ptyId,stopId)});}return;
   case 'stopIfIdle':exact(r,['requestId','kind']);send({requestId,stopped:await this.manager.stopIfIdle()});return;
   case 'stopAll':exact(r,['requestId','kind']);send({requestId,receipts:await this.manager.stopAll()});return;
   default:throw Error('unsupported_request');
  }send({requestId,ok:true});}catch{send({requestId,ok:false,error:'request_rejected'});}
 }
 async disconnect(){await this.manager.nativeDisconnected();await Promise.all([...this.peers.values()].map(p=>p.disconnect()));this.peers.clear();}
}
