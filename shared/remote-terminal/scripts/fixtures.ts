import { writeFileSync } from 'node:fs';
import { encodeFrame, HEADER_SCHEMAS, type Common, type FrameHeader } from '../src/protocol.js';
const base: Common = {v:1,requestId:'r1',transportId:'t1',hostId:'h1',managerEpoch:'m1',policyVersion:'1',stopGeneration:'0'};
const vectors: { name: string; header: FrameHeader; payload: Uint8Array }[] = [
  {name:'create',header:{...base,type:'create',profileId:'default',cols:80,rows:24},payload:new Uint8Array()},
  {name:'input-utf8',header:{...base,type:'input',ptyId:'p1',attachEpoch:'2',inputSeq:'1'},payload:new TextEncoder().encode('中文\r')},
  {name:'output-u64',header:{...base,type:'output',ptyId:'p1',attachEpoch:'2',offset:'9007199254740993'},payload:new TextEncoder().encode('ok')},
  {name:'exited-final-offset',header:{...base,type:'exited',ptyId:'p1',attachEpoch:'2',nextOffset:'9007199254740995',exitCode:0,signal:null},payload:new Uint8Array()},
  {name:'ready',header:{...base,type:'ready',ptyId:'p1',attachEpoch:'2',nextOffset:'9007199254740995'},payload:new Uint8Array()}
];
writeFileSync(new URL('../fixtures/wire-v1.json',import.meta.url),JSON.stringify(vectors.map(v=>({name:v.name,header:v.header,payloadHex:Buffer.from(v.payload).toString('hex'),frameHex:Buffer.from(encodeFrame(v.header,v.payload)).toString('hex')})),null,2)+'\n');
writeFileSync(new URL('../fixtures/header.schema.json',import.meta.url),JSON.stringify({$schema:'https://json-schema.org/draft/2020-12/schema',oneOf:Object.values(HEADER_SCHEMAS)},null,2)+'\n');
// Synthetic native interoperability vector, never a real credential. JS must reject.
const nativeHeader: FrameHeader = {...base,type:'nativeAuthSubmit',challengeId:'q1',lockEpoch:'3'};
const nativeJson = new TextEncoder().encode(JSON.stringify(nativeHeader));
const nativePayload = new TextEncoder().encode('fixture-only');
const nativeFrame = new Uint8Array(8+nativeJson.length+nativePayload.length);
const view = new DataView(nativeFrame.buffer);view.setUint32(0,nativeFrame.length-4);view.setUint32(4,nativeJson.length);
nativeFrame.set(nativeJson,8);nativeFrame.set(nativePayload,8+nativeJson.length);
writeFileSync(new URL('../fixtures/native-only-v1.json',import.meta.url),JSON.stringify({synthetic:true,header:nativeHeader,payloadHex:Buffer.from(nativePayload).toString('hex'),frameHex:Buffer.from(nativeFrame).toString('hex'),jsExpectedError:'native_only'},null,2)+'\n');
// Native pre-admission only: deliberately excluded from application FrameHeader.
const admissionSchema = {
  $schema:'https://json-schema.org/draft/2020-12/schema',type:'object',additionalProperties:false,
  required:['v','type','requestId','transportId','hostId','ticket'],
  properties:{v:{const:1},type:{const:'terminalAdmission'},
    ...Object.fromEntries(['requestId','transportId','hostId'].map(key=>[key,{type:'string',pattern:'^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'}])),
    ticket:{type:'string',minLength:1,maxLength:4096,pattern:'^[\\u0021-\\u007e]+$'}}
};
const admissionHeader={v:1,type:'terminalAdmission',requestId:'r1',transportId:'t1',hostId:'h1',ticket:'synthetic-ticket-not-valid'};
const admissionJson=Buffer.from(JSON.stringify(admissionHeader),'utf8'),admissionFrame=Buffer.alloc(8+admissionJson.length);
admissionFrame.writeUInt32BE(admissionFrame.length-4,0);admissionFrame.writeUInt32BE(admissionJson.length,4);admissionJson.copy(admissionFrame,8);
writeFileSync(new URL('../fixtures/admission.schema.json',import.meta.url),JSON.stringify(admissionSchema,null,2)+'\n');
writeFileSync(new URL('../fixtures/admission-v1.json',import.meta.url),JSON.stringify({synthetic:true,channel:'terminal-control-v1',maxFrameBytes:8192,header:admissionHeader,payloadHex:'',frameHex:admissionFrame.toString('hex'),jsExpectedError:'invalid_header'},null,2)+'\n');
