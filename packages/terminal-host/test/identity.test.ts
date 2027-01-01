import test from 'node:test';import assert from 'node:assert/strict';import {performance} from 'node:perf_hooks';
import {OwnedProcessSession,runHelper,type IdentityHelper,type ProcessIdentity} from '../src/process-identity.js';
const root:ProcessIdentity={pid:100,sid:100,uid:501,status:2,birthSec:1,birthUsec:2,tokenError:0,audit:[1,2,3,4,5,6,7,8]};
function fake(overrides:Partial<IdentityHelper>={}):IdentityHelper{return {inspect:async()=>({error:3}),scan:async()=>({complete:true,members:[]}),signal:async()=>({error:0}),...overrides};}
test('stable-empty proof, scan incompleteness and owner/known-member fences',async()=>{
 assert.equal((await new OwnedProcessSession(root,fake(),501).stop()).confirmed,true);
 assert.equal((await new OwnedProcessSession(root,fake({scan:async()=>({complete:false,members:[]})}),501).stop(60)).reason,'incomplete_scan');
 assert.equal((await new OwnedProcessSession(root,fake({inspect:async()=>root}),501).stop()).reason,'incomplete_scan');
 assert.equal((await new OwnedProcessSession(root,fake({scan:async()=>({complete:true,members:[{...root,uid:502}]})}),501).stop()).reason,'owner_or_session_changed');
 assert.equal((await new OwnedProcessSession(root,fake({scan:async()=>({complete:true,members:[{...root,birthSec:9}]})}),501).stop()).reason,'session_identity_lost');
 assert.throws(()=>new OwnedProcessSession({...root,uid:502},fake(),501));
});
test('exec refreshed token gets TERM before KILL; helper exception remains unknown',async()=>{
 let calls=0;const signals:number[]=[];
 const helper=fake({scan:async()=>({complete:true,members:++calls<3?[root,{...root,pid:101,audit:[...root.audit.slice(0,7),calls]}]:[]}),inspect:async()=>({error:3}),signal:async(_p,s)=>{signals.push(s);return {error:0};}});
 const result=await new OwnedProcessSession(root,helper,501).stop();assert.equal(result.confirmed,true);assert.deepEqual(signals,[15,15]);
 assert.equal((await new OwnedProcessSession(root,fake({scan:async()=>{throw Error('native failure');}}),501).stop()).confirmed,false);
});
test('enforced helper hard deadline leaves event loop responsive',async()=>{
 let tick=false;const timer=setTimeout(()=>{tick=true;},10),start=performance.now();
 await assert.rejects(runHelper(process.execPath,['-e','setInterval(()=>{},1000)'],start+90,90));clearTimeout(timer);
 assert(tick);assert(performance.now()-start<500);
});
test('helper deadline preserves an explicit unknown reason',async()=>{
 const result=await new OwnedProcessSession(root,fake({scan:async()=>{throw Error('helper_deadline');}}),501).stop();assert.equal(result.confirmed,false);assert.equal(result.reason,'helper_deadline');
});
