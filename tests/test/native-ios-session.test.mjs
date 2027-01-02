import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const requireWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { build } = requireWeb('esbuild');
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const compiled = await build({ entryPoints: [fileURLToPath(new URL('../../apps/web/native/session.js', import.meta.url))], bundle: true, write:false, format:'iife', plugins:[{
  name:'isolated-phone', setup(b) {
    b.onResolve({filter:/^\.\/platform\.js$/},()=>({path:'platform',namespace:'fixture'}));
    b.onResolve({filter:/^\.\.\/src\/client\.js$/},()=>({path:'client',namespace:'fixture'}));
    b.onResolve({filter:/^\.\/crypto\.js$/}, args=>args.importer.endsWith('/native/session.js') ? {path:'native',namespace:'fixture'} : undefined);
    b.onLoad({filter:/.*/,namespace:'fixture'},({path})=>({contents:path==='platform'?'':path==='client'?'export const AgentClient = globalThis.Client; export const validatePairing = x=>x;':'export const invoke = globalThis.invoke;'}));
  }}]});
const flush = () => new Promise(r=>setImmediate(r));
test('community scheduler-only and mixed grants keep independent lifecycles and never open a scheduler as chat', async () => {
  for (const mixed of [false, true]) {
    const store = new Map(), events = new Map(), channels = [], stopped = [], paused = [], resumed = [];
    class Client {
      canSend = true; canExecute = true;
      constructor(_, engine, listeners) { this.engine=engine; this.events=listeners; channels.push(engine); }
      async start() {
        this.events.state('ready', '');
        if (this.engine==='scheduler') this.events.frame({ type:'scheduler_snapshot', revision:1,
          snapshot:{version:1, tide:[], works:[], mode:'confirm', scope:{engines:[],canPlan:false}} });
      }
      stop() { stopped.push(this.engine); }
      pause() { paused.push(this.engine); }
      resume() { resumed.push(this.engine); return true; }
    }
    const ctx = { Client, TextEncoder, structuredClone, crypto:{randomUUID}, __NAC_TASKS__:true,
      setTimeout:()=>0, clearTimeout:()=>{}, invoke:(name,k,v)=>{
        if(name==='event') events.set(k,v);
        if(name==='taskWrite'||name==='write') store.set(k,v);
        if(name==='taskRead'||name==='read') return store.get(k);
      } };
    runInNewContext(compiled.outputFiles[0].text,ctx);
    const bridges = mixed ? {scheduler:'tasks', cc:'chat'} : {scheduler:'tasks'};
    ctx.sessionAction('start',{serverUrl:'https://relay.example',accountScope:'owner',web:{deviceId:'phone',bridges}});
    await flush();
    assert.equal(events.has('failed'),false);
    assert.equal(events.get('tasks')?.connected,true);
    assert.equal(events.get('tasks')?.editable,false);
    assert.equal(events.get('view').engine,mixed?'cc':'');
    assert.deepEqual([...events.get('view').engines],mixed?['cc']:[]);
    ctx.sessionAction('engine','scheduler');
    ctx.sessionAction('open',{engine:'scheduler',sessionId:'invalid'});
    ctx.sessionAction('background'); ctx.sessionAction('network',true);
    await flush();
    assert.deepEqual(resumed,[]);
    ctx.sessionAction('foreground'); ctx.sessionAction('close');
    await flush();
    assert.deepEqual(channels,mixed?['scheduler','cc']:['scheduler']);
    for(const list of [stopped,paused,resumed]) assert.deepEqual(list,channels);
  }
});
function app(engine, store = new Map()) {
  const frames=[], notices=[], clocks=[];
  let latest, events, creating, current, fail;
  class Client {
    machineId='m'; canSend=true;
    constructor(_,e,callbacks) { events=callbacks; current=this; }
    async start(){events.state('ready','');}
    async send(frame, protect=true) { if(fail) throw fail; if(frame.type==='cc_term_refresh') assert.equal(protect,true); frames.push(frame); }
    async create(cwd,text,id) { creating=id; }
    async openMedia(wire, media, sessionId) { if(media.encrypted!==true) throw Error('refused'); return 'opened:'+sessionId+':'+wire; }
    stop(){}
    relayConnected=true; calls={pause:0,resume:0,probe:0,reconnect:0}; probeResult=true;
    pause(){this.calls.pause++;} resume(){this.calls.resume++;return false;}
    probe(){this.calls.probe++;return Promise.resolve(this.probeResult);} reconnect(){this.calls.reconnect++;}
    canRegisterPush=true; pushRequests=[]; pushAnswer='registered';
    async registerPush(request){ this.pushRequests.push(request); if(this.pushAnswer instanceof Error) throw this.pushAnswer; return this.pushAnswer; }
  }
  const ctx={Client,TextEncoder,structuredClone,crypto:{randomUUID},clearTimeout:()=>{},setTimeout:(f,ms)=>clocks.push(f),invoke:(name,k,v,...rest)=>{
    if(name==='terminalText')return k;
    if(name==='base64')return Buffer.from(k).toString('base64');
    if(name==='bytes')return Array.from(Buffer.from(k,'base64'));
    if(name==='outboxRead')return store.get('outbox:'+JSON.stringify([k,v,rest[0]]))??null;
    if(name==='outboxWrite')return void store.set('outbox:'+JSON.stringify([k,v,rest[0]]),rest[1]);
    if(name==='read')return store.get(k);
    if(name==='write')store.set(k,v);
    if(name==='event'){ if(k==='view')latest=v; else notices.push([k,v]); }
  }};
  runInNewContext(compiled.outputFiles[0].text,ctx);
  const act=async (name,args)=>{ctx.sessionAction(name,args);await flush()};
  const frame=(f)=>events.frame(f);
  const snapshot=(rows)=>frame({type:engine==='cursor'?'cursor_snapshot':channelEngines.includes(engine)?'gb_snapshot':'cc_snapshot',sessions:rows});
  const start=()=>act('start',{serverUrl:'https://example.test',accountScope:'owner',web:{deviceId:'phone',bridges:{[engine]:'bridge'}}});
  const online=(up)=>{current.canSend=up;events.state(up?'ready':'offline','');};
  const failNext=(error)=>{fail=error;};
  return {start,act,frame,snapshot,frames,notices,clocks,online,failNext,view:()=>latest,pending:()=>creating,client:()=>current};
}
const row={sessionId:'a',sourceDeviceId:'m',cwd:'/project',title:'Synthetic',status:'running'};
const selected={id:'a',source:'m',engine:'codex'};
test('restore only a matching computer, paginate, correlate send and stop',async()=>{
  const store=new Map();let phone=app('codex',store);
  await phone.start();phone.snapshot([row]);await phone.act('select',selected);
  const tail=phone.frames.find(f=>f.type==='cc_get_transcript');
  const respond=(requestId,startIndex,id)=>phone.frame({type:'cc_transcript_result',sessionId:'a',sourceDeviceId:'m',requestId,startIndex,sourceEpoch:'a'.repeat(32),entries:[{uuid:id,kind:'assistant',text:id}]});
  respond(tail.requestId,12,'newer');assert.equal(phone.view().hasOlder,true);
  await phone.act('older');const page=phone.frames.filter(f=>f.type==='cc_get_transcript').at(-1);
  assert.equal(page.fromIndex,0);assert.equal(page.limit,12);respond(page.requestId,0,'oldest');
  assert.deepEqual(Array.from(phone.view().messages,m=>m.text),['oldest','newer']);
  await phone.act('send',{...selected,text:'test message'});const sent=phone.frames.find(f=>f.type==='cc_send');
  assert.equal(phone.view().messages.at(-1).delivery,'sending');
  phone.frame({type:'cc_event',kind:'send_receipt',sessionId:'a',payload:{requestId:'unrelated',ok:true}});
  assert.equal(phone.view().messages.at(-1).delivery,'sending');
  phone.frame({type:'cc_event',kind:'send_receipt',sessionId:'a',payload:{requestId:sent.requestId,ok:true}});
  assert.equal(phone.view().messages.at(-1).delivery,'received');
  phone.frame({type:'cc_event',kind:'codex_observation',sessionId:'a',payload:{generationId:'gen1',connectionEpoch:1,observationState:'observing',status:'running',turnId:'t1',activeTurnId:'t1'}});
  assert.equal(phone.view().canStop,true);await phone.act('interrupt',selected);
  assert.equal(phone.frames.find(f=>f.type==='cc_interrupt').expectedTurnId,'t1');assert.equal(phone.view().canStop,false);
  phone=app('codex',store);await phone.start();phone.snapshot([row]);await flush();assert.equal(phone.view().selected,'a');
  const other=app('codex',store);await other.start();other.snapshot([{...row,sourceDeviceId:'wrong'}]);assert.equal(other.view().selected,'');
});
const channelEngines=['grok','opencode','kimi','hermes','openclaw','dsh','pi','antigravity'];
for(const engine of ['cc','codex','cursor',...channelEngines])test(engine+' initial message follows native creation receipt',async()=>{
  const phone=app(engine);await phone.start();phone.snapshot([]);
  await phone.act('create',{engine,...(engine==='codex'?{hostTarget:'desktop_app'}:{}),cwd:'/project',text:'test'});assert.equal(phone.view().canCreate,false);
  const id=phone.pending();
  const frame=engine==='cc'?{type:'cc_term_hello',sessionId:'canonical',termId:'native-'+id}
    :channelEngines.includes(engine)?{type:'gb_event',kind:'send_receipt',payload:{requestId:id,sessionId:'canonical',ok:true}}
    :{type:engine==='cursor'?'cursor_event':'cc_event',kind:'create_turn_receipt',payload:{intentId:id,canonicalSessionId:'canonical',ok:true}};
  phone.frame({...frame,sourceDeviceId:'wrong'});assert.equal(phone.view().selected,'');
  phone.frame({...frame,sourceDeviceId:'m'});await flush();
  assert.equal(phone.view().selected,'canonical');assert.equal(phone.notices.filter(([name])=>name==='created').length,1);
  if(engine==='cc'){
    assert.equal(phone.frames.filter(f=>f.type==='cc_term_input').length,0);
    phone.frame({type:'cc_term_output',sessionId:'canonical',termId:frame.termId,data:'❯'});await flush();
  }
  assert.equal(phone.frames.filter(f=>['cc_term_input','gb_prompt','cc_send','cursor_send'].includes(f.type)).length,(engine==='cc'||channelEngines.includes(engine))?1:0);
  phone.frame(frame);await flush();assert.equal(phone.notices.filter(([name])=>name==='created').length,1);
});
test('unknown creation preserves text, fences late terminal hello and never repeats first turn',async()=>{
  const phone=app('cc');await phone.start();phone.snapshot([]);await phone.act('create',{engine:'cc',cwd:'/project',text:'test'});
  const id=phone.pending();phone.clocks.forEach(f=>f());
  phone.frame({type:'cc_term_hello',sessionId:'late',termId:'native-'+id});
  assert.equal(phone.view().selected,'');assert.ok(phone.notices.some(([name])=>name==='creationFailed'));assert.equal(phone.frames.length,0);
});

test('a Claude Code terminal dialog and a tool request read as their text and command, not escaped JSON',async()=>{
  const phone=app('cc');await phone.start();phone.snapshot([row]);await phone.act('select',{id:'a',source:'m'});
  phone.frame({type:'cc_term_prompt',sessionId:'a',sourceDeviceId:'m',termId:'terminal',promptId:'p',kind:'permission',title:'Bash command',
    detail:'rm -rf dist\nRemove build output',options:[{index:1,label:'Yes'},{index:2,label:'No'}]});
  let card=phone.view().approvals[0];
  assert.deepEqual(JSON.parse(JSON.stringify(card.fields)),[{kind:'text',label:'',value:'rm -rf dist\nRemove build output'}]);
  assert.equal(card.detail,'','the dialog text is the card; its options are the buttons');
  phone.frame({type:'cc_term_prompt_gone',sourceDeviceId:'m',sessionId:'a',promptId:'p'});
  phone.frame({type:'cc_control_request',sessionId:'a',sourceDeviceId:'m',controlRequestId:'c',toolName:'Bash',input:{command:'npm test',description:'Run tests'}});
  card=phone.view().approvals[0];
  assert.deepEqual(JSON.parse(JSON.stringify(card.fields)),[{kind:'command',label:'命令',value:'npm test'},{kind:'text',label:'说明',value:'Run tests'}]);
  assert.match(card.detail,/"command": "npm test"/,'the raw request is still there, folded');
  assert.deepEqual(Array.from(card.buttons),['仅允许这一次','拒绝']);
});

test('approval stays on the issued computer and session, fences obsolete buttons, waits for a native result',async()=>{
  const phone=app('cc');await phone.start();phone.snapshot([row]);await phone.act('select',{id:'a',source:'m'});
  const prompt={type:'cc_term_prompt',sessionId:'a',sourceDeviceId:'m',termId:'terminal',promptId:'p',title:'Synthetic request',options:[{index:1,label:'One time'}]};
  phone.frame({...prompt,sourceDeviceId:'wrong'});assert.equal(phone.view().approvals.length,0);
  phone.frame(prompt);const old=phone.view().approvals[0].id;
  phone.frame({...prompt,title:'Updated request'});const current=phone.view().approvals[0].id;assert.notEqual(old,current);
  await phone.act('respond',{id:old,index:0});assert.equal(phone.frames.filter(f=>f.type==='cc_term_prompt_answer').length,0);
  await phone.act('respond',{id:current,index:0});assert.equal(phone.view().approvals[0].pending,true);
  await phone.act('respond',{id:current,index:0});assert.equal(phone.frames.filter(f=>f.type==='cc_term_prompt_answer').length,1);
  phone.frame({type:'cc_term_prompt_gone',sourceDeviceId:'m',sessionId:'a',promptId:'p'});assert.equal(phone.view().approvals.length,0);
  phone.frame(prompt);assert.equal(phone.view().approvals.length,0);
});

test('Claude startup consent keeps the draft and never writes it to the terminal',async()=>{
  for(const menu of ['Yes, I trust this folder','Adding a new directory:','No, keep browser tools off']){
    const phone=app('cc');await phone.start();phone.snapshot([row]);
    await phone.act('select',{id:'a',source:'m'});
    await phone.act('send',{id:'a',source:'m',engine:'cc',text:'test message'});
    const id=phone.frames.find(f=>f.type==='cc_term_start').termId;
    phone.frame({type:'cc_term_hello',sessionId:'a',termId:id});
    phone.frame({type:'cc_term_output',sessionId:'a',termId:id,data:menu});
    phone.frame({type:'cc_term_output',sessionId:'a',termId:id,data:'❯'});
    await flush();
    assert.ok(phone.notices.some(([name,reason])=>name==='failed' && reason.includes('Mac')));
    assert.ok(!phone.frames.some(f=>f.type==='cc_term_input'));
    assert.ok(!phone.view().messages.some(m=>m.text===menu));
  }
});

test('a just-created Claude Code session stays open until its computer lists it',async()=>{
  // Real run: a new folder's first Claude prompt waits on folder trust, so the
  // session has no transcript and no catalog row. The catalog that followed
  // the creation closed the conversation and hid its message and notice.
  const phone=app('cc');await phone.start();phone.snapshot([]);
  await phone.act('create',{engine:'cc',cwd:'/new-project',text:'first message'});const id=phone.pending();
  phone.frame({type:'cc_term_hello',sessionId:'canonical',termId:'native-'+id,sourceDeviceId:'m'});await flush();
  phone.snapshot([row]);await flush();
  assert.equal(phone.view().selected,'canonical');
  assert.deepEqual(Array.from(phone.view().rows,r=>r.id),['canonical','a']);
  phone.frame({type:'cc_term_output',sessionId:'canonical',termId:'native-'+id,data:'Yes, I trust this folder'});await flush();
  assert.ok(phone.notices.some(([name,reason])=>name==='failed' && reason.includes('Mac')));
  assert.ok(!phone.frames.some(f=>f.type==='cc_term_input'));
  // Listed by the computer: an ordinary row from then on.
  phone.snapshot([{...row,sessionId:'canonical'},row]);await flush();
  assert.equal(phone.view().selected,'canonical');
  phone.snapshot([row]);await flush();
  assert.equal(phone.view().selected,'','a listed session that disappears closes as before');
  // A created terminal that ends before writing anything is not kept.
  const other=app('cc');await other.start();other.snapshot([]);
  await other.act('create',{engine:'cc',cwd:'/new-project',text:'first'});const second=other.pending();
  other.frame({type:'cc_term_hello',sessionId:'gone',termId:'native-'+second,sourceDeviceId:'m'});await flush();
  other.frame({type:'cc_term_exit',sessionId:'gone',termId:'native-'+second,sourceDeviceId:'m'});
  other.snapshot([]);await flush();
  assert.equal(other.view().selected,'');
});

for(const [engine,listed] of [['codex',''],['grok','canonical']])test(engine+' shows the first message as the title of a created session until the agent names it',async()=>{
  // Real run: a new Codex thread was listed as "未命名会话", a new Grok
  // session under its ID, until the agent named it.
  const phone=app(engine);await phone.start();phone.snapshot([]);
  await phone.act('create',{engine,...(engine==='codex'?{hostTarget:'desktop_app'}:{}),cwd:'/project',text:'Fix the login form\nand add a test'});const id=phone.pending();
  phone.frame(engine==='grok'?{type:'gb_event',kind:'send_receipt',sourceDeviceId:'m',payload:{requestId:id,sessionId:'canonical',ok:true}}
    :{type:'cc_event',kind:'create_turn_receipt',sourceDeviceId:'m',payload:{intentId:id,canonicalSessionId:'canonical',ok:true}});await flush();
  phone.snapshot([{...row,sessionId:'canonical',title:listed}]);await flush();
  const title=()=>phone.view().rows.find(r=>r.id==='canonical').title;
  assert.equal(title(),'Fix the login form');
  phone.snapshot([{...row,sessionId:'canonical',title:'Login form fix'}]);await flush();
  assert.equal(title(),'Login form fix','the agent\'s own title wins once it exists');
  phone.snapshot([{...row,sessionId:'other',title:'Other work'}]);await flush();
  assert.equal(phone.view().rows.find(r=>r.id==='other').title,'Other work');
});

test('a created Claude Code session is followed live and the conversation left behind is not', async () => {
  // Real run: after creating a session the computer still tailed the previous
  // conversation and never the new one, so the new paper only moved on
  // turn-end re-reads.
  const phone=app('cc');await phone.start();phone.snapshot([row]);await flush();
  await phone.act('select',{id:'a',source:'m'});await flush();
  assert.ok(phone.frames.some(f=>f.type==='cc_watch'&&f.sessionId==='a'));
  await phone.act('create',{engine:'cc',cwd:'/new-project',text:'first message'});const id=phone.pending();
  phone.frame({type:'cc_term_hello',sessionId:'canonical',termId:'native-'+id,sourceDeviceId:'m'});await flush();
  assert.equal(phone.view().selected,'canonical');
  assert.deepEqual(phone.frames.filter(f=>['cc_watch','cc_unwatch'].includes(f.type)).map(f=>[f.type,f.sessionId]),
    [['cc_watch','a'],['cc_unwatch','a'],['cc_watch','canonical']]);
  // Opening another listed conversation moves the follow the same way.
  phone.snapshot([{...row,sessionId:'canonical'},row]);await flush();
  await phone.act('select',{id:'a',source:'m'});await flush();
  assert.deepEqual(phone.frames.filter(f=>['cc_watch','cc_unwatch'].includes(f.type)).slice(3).map(f=>[f.type,f.sessionId]),
    [['cc_unwatch','canonical'],['cc_watch','a']]);
});

for(const engine of ['codex','cursor'])test(engine+' opens a conversation the computer confirmed after the phone stopped waiting',async()=>{
  // Real run: a cold Codex runtime confirmed the first turn after about 60 s.
  const phone=app(engine);await phone.start();phone.snapshot([]);
  await phone.act('create',{engine,...(engine==='codex'?{hostTarget:'desktop_app'}:{}),cwd:'/project',text:'first'});const id=phone.pending();
  phone.clocks.forEach(f=>f());
  assert.ok(phone.notices.some(([name])=>name==='creationFailed'));
  const receipt={type:engine==='cursor'?'cursor_event':'cc_event',kind:'create_turn_receipt',sourceDeviceId:'m'};
  phone.frame({...receipt,payload:{intentId:'another',canonicalSessionId:'other',ok:true}});
  phone.frame({...receipt,payload:{intentId:id,ok:false,error:'late failure'}});
  assert.equal(phone.view().selected,'');
  phone.frame({...receipt,payload:{intentId:id,canonicalSessionId:'canonical',ok:true}});await flush();
  assert.equal(phone.view().selected,'canonical');
  assert.equal(phone.notices.filter(([name])=>name==='created').length,1);
  assert.equal(phone.frames.filter(f=>['cc_send','cursor_send'].includes(f.type)).length,0,'the first message was in the create request');
  phone.frame({...receipt,payload:{intentId:id,canonicalSessionId:'canonical',ok:true}});await flush();
  assert.equal(phone.notices.filter(([name])=>name==='created').length,1,'adopted once');
});

test('Claude Code tool images load through a one-record read and media_ready',async()=>{
  const phone=app('cc');await phone.start();phone.snapshot([row]);await phone.act('select',{id:'a',source:'m'});
  const tail=phone.frames.find(f=>f.type==='cc_get_transcript');
  const pending={kind:'image',toolUseId:'read-1',media:{mimeType:'image/png',width:320,height:200}};
  phone.frame({type:'cc_transcript_result',sessionId:'a',sourceDeviceId:'m',requestId:tail.requestId,startIndex:4,sourceEpoch:'e'.repeat(32),
    entries:[{kind:'tool_use',uuid:'read-1',name:'Read',inputJson:'{}'},{kind:'tool_result',toolUseId:'read-1',text:''},pending,{kind:'assistant_text',text:'two colours'}]});
  await flush();
  const reads=()=>phone.frames.filter(f=>f.type==='cc_get_transcript'&&f.limit===1);
  assert.deepEqual(reads().map(f=>[f.fromIndex,f.limit,f.tail]),[[6,1,undefined]]);
  // The first answer starts the upload and still carries the placeholder.
  phone.frame({type:'cc_transcript_result',sessionId:'a',sourceDeviceId:'m',requestId:reads()[0].requestId,startIndex:6,entries:[pending]});
  phone.frame({type:'cc_event',kind:'transcript_append',sessionId:'a',sourceDeviceId:'m',payload:{startIndex:8,entries:[{kind:'assistant_text',text:'more'}]}});
  await flush();
  assert.equal(reads().length,1,'asked once until the computer says the image is ready');
  phone.frame({type:'cc_event',kind:'transcript_hint',sessionId:'a',sourceDeviceId:'m',payload:{reason:'media_ready',startIndex:6}});await flush();
  assert.equal(reads().length,2);
  const ready={...pending,media:{...pending.media,url:'https://example.test/selfhost/media/'+randomUUID()+'/'+'c'.repeat(43),encrypted:true}};
  phone.frame({type:'cc_transcript_result',sessionId:'a',sourceDeviceId:'m',requestId:reads()[1].requestId,startIndex:6,entries:[ready]});await flush();
  const image=phone.view().messages.find(m=>m.block?.seq===6);
  assert.equal(image.block.media.url,ready.media.url);
  assert.equal(phone.view().messages.filter(m=>m.block?.seq===6).length,1,'the row is replaced, never appended');
});

test('authorized Codex reopens an off-page native thread once its computer resolves it', async()=>{
  const store=new Map();
  let phone=app('codex',store);
  await phone.start();
  assert.equal(phone.view().engine,'codex');
  phone.snapshot([row]); await phone.act('select',selected);
  phone=app('codex',store); await phone.start();
  phone.snapshot([]); phone.snapshot([]);
  assert.equal(phone.view().restoreID,'a');
  const requests=phone.frames.filter(f=>f.type==='cc_refresh_sessions');
  assert.equal(requests.length,1);
  assert.deepEqual(Array.from(requests[0].codexWindow.includeIds),['a']);
  assert.equal(phone.view().editable,false);
  phone.snapshot([row]); await flush();
  assert.equal(phone.view().selected,'a');
  assert.ok(phone.frames.some(f=>f.type==='cc_get_transcript' && f.sessionId==='a'));
  assert.ok(!phone.frames.some(f=>f.type==='cc_send'));
});

test('finished Claude terminal reads the saved reply without replaying input or subscribing again', async () => {
  const phone = app('cc');
  await phone.start();
  phone.snapshot([row]);
  await phone.act('select', { id: 'a', source: 'm' });
  const reads = () => phone.frames.filter(f => f.type === 'cc_get_transcript');
  const respond = entries => phone.frame({ type: 'cc_transcript_result', sessionId: 'a', sourceDeviceId: 'm',
    requestId: reads().at(-1).requestId, entries });
  respond([]);
  await phone.act('send', { id: 'a', source: 'm', engine: 'cc', text: 'question' });
  const termId = phone.frames.find(f => f.type === 'cc_term_start').termId;
  phone.frame({ type: 'cc_term_hello', sessionId: 'a', termId });
  phone.frame({ type: 'cc_term_output', sessionId: 'a', termId, data: '❯' });
  await flush();
  const finished = { type: 'cc_event', sessionId: 'a', sourceDeviceId: 'm', kind: 'term_turn',
    payload: { running: false, outcome: 'completed' } };
  phone.frame({ ...finished, sessionId: 'another' });
  assert.equal(reads().length, 1);
  phone.frame(finished);
  await flush();
  assert.equal(reads().length, 2);
  respond([{ uuid: 'native-reply', kind: 'assistant', text: 'answer' }]);
  phone.frame(finished);
  await flush();
  assert.ok(phone.view().messages.some(m => m.text === 'answer'));
  assert.equal(reads().length, 2);
  assert.equal(phone.frames.filter(f => f.type === 'cc_watch').length, 1);
  assert.equal(phone.frames.filter(f => f.type === 'cc_term_input').length, 1);
});

test('open ACP conversation reconciles desktop edits even when the catalog timestamp stays unchanged', async () => {
  const phone = app('opencode');
  await phone.start();
  phone.snapshot([row]);
  await phone.act('select', { ...selected, engine: 'opencode' });
  const first = phone.frames.find(frame => frame.type === 'gb_history');
  assert.ok(first);
  phone.frame({ type:'gb_event', kind:'history_snapshot', sessionId:'a', sourceDeviceId:'m',
    payload:{requestId:first.requestId, turns:[], startIndex:0, outcome:'complete'} });
  assert.equal(phone.view().historyLoaded, true);
  const timers = phone.clocks.slice();
  for (const tick of timers) tick();
  await flush();
  assert.equal(phone.frames.filter(frame => frame.type === 'gb_history').length, 2);
  assert.equal(phone.view().readingHistory, false);
  assert.equal(phone.frames.some(frame => frame.type === 'gb_prompt'), false);
});
test('an undelivered bubble can be retried as a new request or discarded back to the composer', async () => {
  const phone = app('codex');
  await phone.start(); phone.snapshot([row]); await phone.act('select', selected);
  const tail = phone.frames.find(f => f.type === 'cc_get_transcript');
  phone.frame({ type: 'cc_transcript_result', sessionId: 'a', sourceDeviceId: 'm', requestId: tail.requestId, startIndex: 0, sourceEpoch: 'a'.repeat(32),
    entries: [{ uuid: 'h1', kind: 'user_text', text: 'earlier', timestamp: '2026-11-28T08:05:00Z' }] });
  assert.equal(phone.view().messages[0].at, Date.parse('2026-11-28T08:05:00Z'));
  await phone.act('send', { ...selected, text: 'first try' });
  const first = phone.frames.filter(f => f.type === 'cc_send').at(-1);
  assert.ok(Number.isFinite(phone.view().messages.at(-1).at));
  phone.frame({ type: 'cc_event', kind: 'send_receipt', sessionId: 'a', payload: { requestId: first.requestId, ok: false, error: 'declined' } });
  assert.equal(phone.view().messages.at(-1).delivery, 'refused');
  // Only refused/unknown bubbles respond; a delivered one is never resent.
  await phone.act('retry', { id: 'h1' });
  assert.equal(phone.frames.filter(f => f.type === 'cc_send').length, 1);
  await phone.act('retry', { id: first.requestId });
  const sends = phone.frames.filter(f => f.type === 'cc_send');
  assert.equal(sends.length, 2); assert.notEqual(sends[1].requestId, first.requestId); assert.equal(sends[1].content, 'first try');
  assert.deepEqual(Array.from(phone.view().messages, m => [m.text, m.delivery]), [['earlier', undefined], ['first try', 'sending']]);
  phone.frame({ type: 'cc_event', kind: 'send_receipt', sessionId: 'a', payload: { requestId: sends[1].requestId, ok: false, error: 'declined' } });
  await phone.act('discard', { id: sends[1].requestId });
  assert.deepEqual(Array.from(phone.view().messages, m => m.text), ['earlier']);
  assert.deepEqual(JSON.parse(JSON.stringify(phone.notices.filter(([kind]) => kind === 'restoreDraft').map(([, value]) => value))), [{ id: 'a', source: 'm', engine: 'codex', text: 'first try' }]);
});

test('a conversation that cannot continue here says why and what to do, and its text comes back', async () => {
  const shown = new Set();
  const says = (phone, pattern) => { const { detail } = phone.view(); assert.match(detail, pattern); assert.doesNotMatch(detail, /_/); shown.add(detail); };
  const code = 'external_session_unavailable', outside = { ...row, controlDisabledReason: code };
  const open = async (engine, listed) => {
    const phone = app(engine);
    await phone.start(); phone.snapshot([listed]); await phone.act('select', { ...selected, engine });
    return phone;
  };
  for (const engine of ['cc', 'codex', 'grok', 'kimi']) {
    const phone = await open(engine, outside);
    assert.equal(phone.view().editable, false);
    says(phone, /没有这条会话的新建记录.*原应用或终端里继续，或新建一条会话/);
  }
  says(await open('cursor', { ...row, runtimeKind: 'legacy_acp', controllable: false }), /没有这条会话的新建记录/);
  says(await open('cc', { ...row, controlDisabledReason: 'cc_session_active_elsewhere' }), /在电脑上继续这条会话/);

  const phone = await open('kimi', row), text = () => phone.view().messages.at(-1);
  const event = (kind, payload) => phone.frame({ type: 'gb_event', kind, sessionId: 'a', sourceDeviceId: 'm', payload });
  event('history_snapshot', { requestId: phone.frames.find(f => f.type === 'gb_history').requestId, ok: false, outcome: 'unavailable', error: code, failure: { code } });
  says(phone, /新建一条会话/);
  for (const [error, pattern] of [[code, /新建一条会话/], ['acp_app_in_use', /Automations/]]) {
    await phone.act('send', { ...selected, engine: 'kimi', text: error });
    event('send_receipt', { requestId: phone.frames.filter(f => f.type === 'gb_prompt').at(-1).requestId, ok: false, error, safeToRetry: true });
    assert.deepEqual([text().text, text().delivery], [error, 'refused']); says(phone, pattern);
  }
  // Written offline; once the computer is back its list says it cannot go out.
  phone.online(false); await phone.act('send', { ...selected, engine: 'kimi', text: 'later' });
  assert.equal(text().delivery, 'waiting');
  phone.snapshot([outside]); phone.online(true); await flush();
  assert.deepEqual([text().text, text().delivery], ['later', 'refused']);
  assert.equal(phone.frames.filter(f => f.type === 'gb_prompt').length, 2);
  await phone.act('discard', { id: text().id });
  assert.equal(phone.notices.filter(([name]) => name === 'restoreDraft').at(-1)[1].text, 'later');

  const cursor = await open('cursor', { ...row, runtimeKind: 'desktop', desktopCanSend: true, capabilityRevision: 'r' });
  await cursor.act('send', { ...selected, engine: 'cursor', text: 'window closed' });
  const { intentId } = cursor.frames.find(f => f.type === 'cursor_send');
  cursor.frame({ type: 'cursor_event', kind: 'delivery', sessionId: 'a', sourceDeviceId: 'm', payload: { intentId, state: 'failedBeforeHandoff', code: 'cursor_desktop_thread_not_sendable' } });
  assert.equal(cursor.view().messages.at(-1).delivery, 'refused'); says(cursor, /Cursor 没有打开这条会话/);
  says(await open('cursor', { ...row, runtimeKind: 'desktop', desktopCanSend: false }), /Cursor 没有打开这条会话/);

  const english = readFileSync(new URL('../../apps/ios/Lite/en.lproj/SessionUI.strings', import.meta.url), 'utf8');
  assert.equal(shown.size, 4);
  for (const sentence of shown) assert.ok(english.includes(`"${sentence}" = "`), sentence);
});

const sent = phone => phone.frames.filter(f => f.type === 'cc_send');
const transcript = (phone, entries) => {
  const read = phone.frames.filter(f => f.type === 'cc_get_transcript').at(-1);
  phone.frame({ type: 'cc_transcript_result', sessionId: 'a', sourceDeviceId: 'm', requestId: read.requestId, startIndex: 0, sourceEpoch: 'a'.repeat(32), entries });
};
test('a message written offline waits on the phone and is sent in order once the computer is back', async () => {
  const phone = app('codex');
  await phone.start(); phone.snapshot([row]); await phone.act('select', selected); transcript(phone, []);
  phone.online(false);
  assert.equal(phone.view().editable, true);
  await phone.act('send', { ...selected, text: 'one' });
  await phone.act('send', { ...selected, text: 'two' });
  assert.equal(sent(phone).length, 0);
  assert.deepEqual(Array.from(phone.view().messages, m => [m.text, m.delivery]), [['one', 'waiting'], ['two', 'waiting']]);
  assert.equal(phone.notices.filter(([name]) => name === 'submitted').length, 2);
  const waitingID = phone.view().messages[0].id;
  phone.online(true); await flush(); await flush();
  assert.deepEqual(Array.from(sent(phone), f => f.content), ['one', 'two']);
  assert.equal(sent(phone)[0].requestId, waitingID);
  assert.deepEqual(Array.from(phone.view().messages, m => m.delivery), ['sending', 'sending']);
});
test('a send the connection drops before it leaves the phone goes back to waiting, never to unconfirmed', async () => {
  const phone = app('codex');
  await phone.start(); phone.snapshot([row]); await phone.act('select', selected); transcript(phone, []);
  phone.failNext(new Error('Connection changed before sending; your draft is safe'));
  await phone.act('send', { ...selected, text: 'hello' });
  assert.equal(phone.view().messages.at(-1).delivery, 'waiting');
  phone.failNext(new Error('Computer encryption key is unavailable'));
  phone.online(false); phone.online(true); await flush();
  assert.equal(phone.view().messages.at(-1).delivery, 'failed');
  assert.equal(phone.view().messages.at(-1).reason, '消息没有发出');
  phone.failNext(undefined);
  await phone.act('discard', { id: phone.view().messages.at(-1).id });
  assert.equal(phone.view().messages.length, 0);
  assert.equal(phone.notices.filter(([name]) => name === 'restoreDraft').at(-1)[1].text, 'hello');
});
test('undelivered bubbles survive a restart; a confirmed copy in history replaces an unconfirmed one', async () => {
  const store = new Map();
  let phone = app('codex', store);
  await phone.start(); phone.snapshot([row]); await phone.act('select', selected); transcript(phone, []);
  await phone.act('send', { ...selected, text: 'declined' });
  phone.frame({ type: 'cc_event', kind: 'send_receipt', sessionId: 'a', payload: { requestId: sent(phone)[0].requestId, ok: false, error: 'declined' } });
  await phone.act('send', { ...selected, text: 'arrived later' });
  await phone.act('send', { ...selected, text: 'delivered' });
  phone.frame({ type: 'cc_event', kind: 'send_receipt', sessionId: 'a', payload: { requestId: sent(phone)[2].requestId, ok: true } });
  phone.online(false);
  await phone.act('send', { ...selected, text: 'offline' });
  // The app quits here: 'arrived later' had no receipt, 'offline' never left.
  phone = app('codex', store);
  await phone.start(); phone.snapshot([row]); await flush();
  assert.equal(phone.view().selected, 'a');
  assert.deepEqual(Array.from(phone.view().messages, m => [m.text, m.delivery]),
    [['declined', 'refused'], ['arrived later', 'unknown'], ['offline', 'sending']]);
  assert.equal(sent(phone).at(-1).content, 'offline');
  transcript(phone, [{ uuid: 'h1', kind: 'user_text', text: 'arrived later', timestamp: new Date().toISOString() }]);
  assert.deepEqual(Array.from(phone.view().messages, m => [m.text, m.delivery]),
    [['arrived later', undefined], ['declined', 'refused'], ['offline', 'sending']]);
});

test('Claude Code carries structured transcript blocks, live appends and live status to the native paper', async () => {
  const phone = app('cc');
  await phone.start(); phone.snapshot([row]); await phone.act('select', { id: 'a', source: 'm' });
  const reads = () => phone.frames.filter(f => f.type === 'cc_get_transcript');
  phone.frame({ type: 'cc_transcript_result', sessionId: 'a', sourceDeviceId: 'm', requestId: reads()[0].requestId, startIndex: 10, sourceEpoch: 'a'.repeat(32), entries: [
    { kind: 'user_text', text: 'Fix it', timestamp: '2026-11-30T08:00:00Z' },
    { kind: 'tool_use', uuid: 'toolu_1', name: 'Read', inputJson: '{"file_path":"a.ts"}' },
  ] });
  let lines = phone.view().messages;
  assert.deepEqual(Array.from(lines, m => m.block?.seq), [10, 11]);
  assert.equal(lines[1].block.name, 'Read'); assert.equal(lines[1].block.inputJson, '{"file_path":"a.ts"}');
  assert.equal(phone.view().cc.working, false);
  phone.frame({ type: 'cc_event', kind: 'tui_status', sessionId: 'a', sourceDeviceId: 'm', payload: { verb: 'Reading', elapsed_seconds: 4, output_tokens: 90 } });
  assert.equal(phone.view().cc.verb, 'Reading'); assert.equal(phone.view().cc.outputTokens, 90);
  phone.frame({ type: 'cc_event', kind: 'tui_status', sessionId: 'other', sourceDeviceId: 'm', payload: { verb: 'Elsewhere' } });
  assert.equal(phone.view().cc.verb, 'Reading', 'another conversation never paints this paper');
  phone.frame({ type: 'cc_event', kind: 'transcript_append', sessionId: 'a', sourceDeviceId: 'm', payload: { startIndex: 12, entries: [
    { kind: 'tool_result', toolUseId: 'toolu_1', text: '' }, { kind: 'assistant_text', text: 'Fixed.', outputTokens: 12 },
  ] } });
  lines = phone.view().messages;
  assert.deepEqual(Array.from(lines, m => m.block?.seq), [10, 11, 12, 13]);
  assert.equal(lines[2].block.toolUseId, 'toolu_1');
  assert.equal(reads().length, 1);
  // A missed range re-reads the newest window; the paper stays meanwhile.
  phone.frame({ type: 'cc_event', kind: 'transcript_append', sessionId: 'a', sourceDeviceId: 'm', payload: { startIndex: 20, entries: [{ kind: 'assistant_text', text: 'After a gap' }] } });
  assert.equal(reads().length, 2);
  assert.equal(phone.view().messages.length, 4, 'records past the missed range are not painted');
  assert.equal(phone.view().readingHistory, false, 'the re-read is passive');
  await phone.act('back');
  assert.equal(phone.view().cc, undefined);
});

test('a downloaded transcript image is opened by the session protocol for the open conversation only', async () => {
  const phone = app('cc');
  await phone.start(); phone.snapshot([row]);
  await phone.act('openImage', { requestId: 'r0', wire: 'AAAA', media: { encrypted: true, mimeType: 'image/png' } });
  assert.deepEqual(phone.notices.find(([name]) => name === 'image')[1].requestId, 'r0');
  assert.ok(phone.notices.find(([name]) => name === 'image')[1].error);
  await phone.act('select', { id: 'a', source: 'm' });
  await phone.act('openImage', { requestId: 'r1', wire: 'AAAA', media: { encrypted: true, mimeType: 'image/png' } });
  await phone.act('openImage', { requestId: 'r2', wire: 'AAAA', media: { mimeType: 'image/png' } });
  const images = phone.notices.filter(([name]) => name === 'image').map(([, value]) => value);
  assert.deepEqual(JSON.parse(JSON.stringify(images.slice(1))), [{ requestId: 'r1', data: 'opened:a:AAAA' }, { requestId: 'r2', error: 'refused' }]);
});

test('Claude Code heals a missed range after the opening read and follows terminal turn signals without a request ID', async () => {
  const phone = app('cc');
  await phone.start(); phone.snapshot([row]); await phone.act('select', { id: 'a', source: 'm' });
  const reads = () => phone.frames.filter(f => f.type === 'cc_get_transcript');
  // The watch's first append arrives while the opening read is still out.
  phone.frame({ type: 'cc_event', kind: 'transcript_append', sessionId: 'a', sourceDeviceId: 'm', payload: { startIndex: 1000, entries: [{ kind: 'assistant_text', text: 'newest' }] } });
  assert.equal(phone.view().messages.length, 0, 'no hole is painted');
  assert.equal(reads().length, 1, 'the open read is not interrupted');
  phone.frame({ type: 'cc_transcript_result', sessionId: 'a', sourceDeviceId: 'm', requestId: reads()[0].requestId, startIndex: 800, sourceEpoch: 'a'.repeat(32),
    entries: Array.from({ length: 200 }, (_, i) => ({ kind: 'assistant_text', text: 'r' + (800 + i) })) });
  assert.equal(phone.view().messages.length, 200);
  assert.equal(reads().length, 2, 'the newest window is re-read once the open read finished');
  assert.equal(phone.view().readingHistory, false);
  phone.frame({ type: 'cc_event', kind: 'term_turn', sessionId: 'a', sourceDeviceId: 'm', payload: { running: true } });
  assert.equal(phone.view().cc.working, true);
  phone.frame({ type: 'cc_event', kind: 'term_turn', sessionId: 'a', sourceDeviceId: 'm', payload: { running: false } });
  assert.equal(phone.view().cc.working, false);
  // An append record of an unknown kind never breaks the connection.
  phone.frame({ type: 'cc_event', kind: 'transcript_append', sessionId: 'a', sourceDeviceId: 'm', payload: { startIndex: 1000, entries: [{ role: 'assistant', text: 'plain' }] } });
  assert.ok(phone.view().messages.some(m => m.text === 'plain' && !m.block));
});
test('each mode reopens its own last conversation on this computer; a mode without one opens its home', async () => {
  const store=new Map(); const phone=app('cc',store);
  await phone.act('start',{serverUrl:'https://example.test',accountScope:'owner',web:{deviceId:'phone',bridges:{cc:'b1',codex:'b2'}}});
  phone.snapshot([{...row,sessionId:'a'}]); await phone.act('select',{id:'a',source:'m'});
  await phone.act('engine','codex'); phone.snapshot([{...row,sessionId:'b'},{...row,sessionId:'newest'}]); await flush();
  assert.equal(phone.view().selected,'','never the newest conversation: the home page');
  await phone.act('select',{id:'b',source:'m'});
  await phone.act('engine','cc'); assert.equal(phone.view().restoreID,'a','cache-first: the saved conversation is named before the list arrives');
  phone.snapshot([{...row,sessionId:'a'}]); await flush(); assert.equal(phone.view().selected,'a');
  await phone.act('back');
  await phone.act('engine','codex'); phone.snapshot([{...row,sessionId:'b'}]); await flush(); assert.equal(phone.view().selected,'b');
  await phone.act('engine','cc'); phone.snapshot([{...row,sessionId:'a'}]); await flush(); assert.equal(phone.view().selected,'','returned home stays home');
  // A conversation from another computer is never reopened.
  await phone.act('engine','codex'); phone.snapshot([{...row,sessionId:'b',sourceDeviceId:'another'}]); await flush();
  assert.equal(phone.view().selected,'');
});
test('background stops polling; foreground reconfirms with probes and replaces a dead socket without resending', async () => {
  const phone=app('codex'); await phone.start(); phone.snapshot([row]); await phone.act('select',selected);
  const read=phone.frames.find(f=>f.type==='cc_get_transcript');
  phone.frame({type:'cc_transcript_result',sessionId:'a',sourceDeviceId:'m',requestId:read.requestId,startIndex:0,sourceEpoch:'a'.repeat(32),entries:[{uuid:'one',kind:'assistant',text:'one'}]});
  await phone.act('send',{...selected,text:'already attempted'});
  const sends=()=>phone.frames.filter(f=>f.type==='cc_send').length; assert.equal(sends(),1);
  const client=phone.client(); const reads=()=>phone.frames.filter(f=>f.type==='cc_get_transcript').length;
  await phone.act('background'); assert.equal(client.calls.pause,1);
  const before=reads();
  await phone.act('foreground'); await flush();
  assert.equal(client.calls.resume,1); assert.equal(client.calls.probe,1); assert.equal(client.calls.reconnect,0);
  assert.equal(reads(),before+1,'a live socket re-reads the open conversation');
  client.probeResult=false;
  await phone.act('network',true); await flush();
  assert.equal(client.calls.probe,2);
  // Probe timeouts retry after 2 s and 5 s; only then is the socket replaced.
  for(let retry=0; retry<2; retry++){ phone.clocks.at(-1)(); await flush(); await flush(); }
  assert.equal(client.calls.probe,4); assert.equal(client.calls.reconnect,1);
  assert.equal(phone.view().phoneOnline,true);
  await phone.act('network',false); assert.equal(phone.view().phoneOnline,false);
  assert.equal(sends(),1,'nothing already attempted is sent again');
});
test('refresh while not synchronized always reconnects', async () => {
  const phone=app('codex'); await phone.start(); phone.snapshot([row]);
  phone.online(false); await phone.act('refresh');
  assert.equal(phone.client().calls.reconnect,1);
});
test('Claude Code returning to the foreground during a read re-reads the newest window after it, once', async () => {
  const phone = app('cc'); await phone.start(); phone.snapshot([row]); await phone.act('select', { id: 'a', source: 'm' });
  const reads = () => phone.frames.filter(f => f.type === 'cc_get_transcript');
  phone.frame({ type: 'cc_event', kind: 'term_turn', sessionId: 'a', sourceDeviceId: 'm', payload: { running: true } });
  await phone.act('background'); await phone.act('foreground'); await flush();
  assert.equal(reads().length, 1, 'the opening read is still out: it is not interrupted');
  phone.frame({ type: 'cc_transcript_result', sessionId: 'a', sourceDeviceId: 'm', requestId: reads()[0].requestId, startIndex: 0, sourceEpoch: 'a'.repeat(32), entries: [{ kind: 'assistant_text', text: 'x' }] });
  assert.equal(reads().length, 2, 'records written while suspended are read after it');
  phone.frame({ type: 'cc_transcript_result', sessionId: 'a', sourceDeviceId: 'm', requestId: reads()[1].requestId, startIndex: 0, sourceEpoch: 'a'.repeat(32), entries: [{ kind: 'assistant_text', text: 'x' }] });
  assert.equal(reads().length, 2, 'the heal runs once');
  // A replaced connection cannot vouch for the old turn signal.
  phone.online(false);
  assert.equal(phone.view().cc.working, false);
});

test('notification registration goes to the computer once per wish, waits for a ready connection and reports the outcome', async () => {
  const phone = app('cc');
  await phone.start();
  phone.online(false);
  await phone.act('pushRegister', { token: 'ab'.repeat(32), apnsEnvironment: 'production', bundleId: 'ai.nexting.opensource.sessions', titleEnabled: false });
  assert.equal(phone.client().pushRequests.length, 0, 'nothing is sent while the computer is not ready');
  phone.online(true); await flush(); await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(phone.client().pushRequests)), [{ op: 'register', registration: { deviceId: 'phone', token: 'ab'.repeat(32), apnsEnvironment: 'production', bundleId: 'ai.nexting.opensource.sessions', titleEnabled: false } }]);
  assert.deepEqual(JSON.parse(JSON.stringify(phone.notices.filter(([name]) => name === 'push'))), [['push', { state: 'registered' }]]);
  // Reconnecting does not send the same registration again.
  phone.online(false); phone.online(true); await flush(); await flush();
  assert.equal(phone.client().pushRequests.length, 1);
  // Turning titles on is a new wish; turning notifications off unregisters.
  await phone.act('pushRegister', { token: 'ab'.repeat(32), apnsEnvironment: 'production', bundleId: 'ai.nexting.opensource.sessions', titleEnabled: true });
  phone.client().pushAnswer = 'unregistered';
  await phone.act('pushUnregister');
  assert.deepEqual(JSON.parse(JSON.stringify(phone.client().pushRequests.slice(1).map(r => r.op === 'register' ? r.registration.titleEnabled : r.op))), [true, 'unregister']);
  // An older computer bridge cannot take it: say so instead of failing.
  const old = app('codex');
  await old.start(); old.client().canRegisterPush = false;
  await old.act('pushRegister', { token: 'cd'.repeat(32), apnsEnvironment: 'sandbox', bundleId: 'ai.nexting.opensource.sessions', titleEnabled: true });
  assert.deepEqual(JSON.parse(JSON.stringify(old.notices.filter(([name]) => name === 'push'))), [['push', { state: 'computer_update_needed' }]]);
  assert.equal(old.notices.some(([name]) => name === 'failed'), false);
});

test('a finished turn or an approval request raises one local signal; replays and the open conversation are marked', async () => {
  const phone = app('cc');
  await phone.start();
  phone.snapshot([{ ...row, sessionId: 'a', title: 'Synthetic' }, { ...row, sessionId: 'b', title: 'Other' }]);
  await phone.act('select', { id: 'a', source: 'm', engine: 'cc' });
  const turn = (sessionId, payload) => phone.frame({ type: 'cc_event', kind: 'term_turn', sessionId, sourceDeviceId: 'm', payload });
  turn('b', { running: false, outcome: 'completed', turnId: 'old' }); // replay
  turn('b', { running: true, turnId: 't1' });
  turn('b', { running: false, outcome: 'completed', turnId: 't1' });
  turn('b', { running: false, outcome: 'completed', turnId: 't1' });
  phone.frame({ type: 'cc_control_request', sessionId: 'a', sourceDeviceId: 'm', controlRequestId: 'c1', toolName: 'Bash', input: {} });
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(phone.notices.filter(([name]) => name === 'signal').map(([, value]) => value))), [
    { kind: 'done', engine: 'cc', sessionId: 'b', title: 'Other', viewing: false },
    { kind: 'needs_approval', engine: 'cc', sessionId: 'a', title: 'Synthetic', viewing: true },
  ]);
});

test('a tapped notification opens that conversation, also after its catalog arrives', async () => {
  const phone = app('cc');
  await phone.start();
  await phone.act('open', { engine: 'cc', sessionId: 'b' });
  assert.equal(phone.view().selected, '');
  phone.snapshot([{ ...row, sessionId: 'a' }, { ...row, sessionId: 'b', title: 'Other' }]);
  await flush(); await flush();
  assert.equal(phone.view().selected, 'b', 'the conversation opens once its row exists');
  await phone.act('open', { engine: 'cc', sessionId: 'a' });
  assert.equal(phone.view().selected, 'a');
  await phone.act('open', { engine: 'cursor', sessionId: 'x' }); // not granted by this pairing
  await phone.act('open', { engine: 'cc', sessionId: '' });
  assert.equal(phone.view().selected, 'a', 'an unknown engine or empty id changes nothing');
});

test('Codex carries structured records, settles live rows, heals a missed range and reads a file through the computer', async () => {
  const phone = app('codex');
  await phone.start(); phone.snapshot([row]); await phone.act('select', selected);
  const reads = () => phone.frames.filter(f => f.type === 'cc_get_transcript');
  phone.frame({ type: 'cc_transcript_result', sessionId: 'a', sourceDeviceId: 'm', requestId: reads()[0].requestId, startIndex: 20, sourceEpoch: 'a'.repeat(32), entries: [
    { kind: 'user_text', text: 'Raise the limit', timestamp: '2026-11-30T08:00:00Z' },
    { kind: 'tool_use', uuid: 'call_1', name: 'shell', inputJson: '{"command":"rg limit"}', commandActions: [{ type: 'search', command: 'rg limit', query: 'limit' }] },
  ] });
  let lines = phone.view().messages;
  assert.deepEqual(Array.from(lines, m => m.codex?.seq), [20, 21]);
  assert.equal(lines[1].codex.commandActions[0].query, 'limit');
  assert.equal(phone.view().codexLive.working, false);
  // A streaming answer is a live row until the rollout commits it.
  phone.frame({ type: 'cc_event', kind: 'stream_text_delta', sessionId: 'a', sourceDeviceId: 'm', payload: { itemId: 'msg_1', turnId: 't1', text: 'Done' } });
  assert.equal(phone.view().messages.at(-1).text, 'Done'); assert.equal(phone.view().messages.at(-1).codex, undefined);
  phone.frame({ type: 'cc_event', kind: 'activity_status', sessionId: 'a', sourceDeviceId: 'm', payload: { phase: 'runningCommand', active: true, summary: 'swift test' } });
  assert.equal(phone.view().codexLive.activity.phase, 'runningCommand');
  phone.frame({ type: 'cc_event', kind: 'transcript_append', sessionId: 'a', sourceDeviceId: 'm', payload: { startIndex: 22, entries: [
    { kind: 'tool_result', uuid: 'tool-result-call_1', text: 'Paging.swift:2' }, { kind: 'assistant_text', text: 'Done', outputTokens: 9 },
  ] } });
  lines = phone.view().messages;
  assert.deepEqual(Array.from(lines, m => m.codex?.seq), [20, 21, 22, 23], 'the committed answer replaces its live row');
  // The bridge's push-only tail is not a second source of records.
  phone.frame({ type: 'cc_event', kind: 'transcript_append', sessionId: 'a', sourceDeviceId: 'm', payload: { pushOnly: true, entries: [{ kind: 'assistant_text', text: 'Done' }] } });
  assert.equal(phone.view().messages.length, 4);
  assert.equal(reads().length, 1);
  phone.frame({ type: 'cc_event', kind: 'transcript_append', sessionId: 'a', sourceDeviceId: 'm', payload: { startIndex: 40, entries: [{ kind: 'assistant_text', text: 'after a gap' }] } });
  assert.equal(reads().length, 2, 'a missed range re-reads the newest window');
  assert.equal(phone.view().messages.length, 4);
  // Opening a file asks the computer; the phone never touches a local path.
  await phone.act('readFile', { requestId: 'file-0001', path: '/project/Paging.swift' });
  const meta = phone.frames.find(f => f.type === 'cc_read_file');
  assert.deepEqual({ ...meta }, { type: 'cc_read_file', requestId: 'file-0001', sessionId: 'a', path: '/project/Paging.swift', cwd: '/project', metadataOnly: true, maxBytes: 524288 });
  phone.frame({ type: 'cc_file_result', sessionId: 'a', requestId: 'file-0001', kind: 'text', family: 'text', sourceFingerprint: 'fp' });
  await flush();
  const stream = phone.frames.find(f => f.type === 'cc_file_stream_start');
  assert.equal(stream.sourceFingerprint, 'fp');
  phone.frame({ type: 'cc_file_stream_chunk', requestId: stream.requestId, sessionId: 'a', sequence: 0, contentBase64: Buffer.from('let limit = 200').toString('base64') });
  await flush();
  assert.ok(phone.frames.some(f => f.type === 'cc_file_stream_ack' && f.sequence === 0));
  phone.frame({ type: 'cc_file_stream_end', requestId: stream.requestId, bytesSent: 15 });
  const file = phone.notices.find(([name]) => name === 'file')[1];
  assert.equal(Buffer.from(file.data, 'base64').toString(), 'let limit = 200');
  await phone.act('back');
  assert.equal(phone.view().codexLive, undefined);
});
test('ACP agents carry positioned records, settle the sent bubble, heal a hole and read a file through the computer', async () => {
  const phone = app('kimi');
  await phone.start(); phone.snapshot([row]); await phone.act('select', { ...selected, engine: 'kimi' });
  const reads = () => phone.frames.filter(f => f.type === 'gb_history');
  const event = (kind, payload) => phone.frame({ type: 'gb_event', kind, sessionId: 'a', sourceDeviceId: 'm', payload });
  event('history_snapshot', { requestId: reads()[0].requestId, startIndex: 0, outcome: 'complete', turns: [
    { role: 'user', text: 'hello', acp: { seq: 0, kind: 'user', text: 'hello' } },
    { role: 'tool', text: 'Read · completed', acp: { seq: 1, kind: 'tool', toolCallId: 't1', title: 'Read', status: 'completed', input: '{"path":"a.md"}', private: 'x' } },
  ] });
  let lines = phone.view().messages;
  assert.deepEqual(Array.from(lines, m => m.acp?.seq), [0, 1]);
  assert.equal(lines[1].acp.private, undefined);
  await phone.act('send', { ...selected, engine: 'kimi', text: 'write notes' });
  const prompt = phone.frames.find(f => f.type === 'gb_prompt');
  assert.equal(phone.view().messages.at(-1).delivery, 'sending');
  event('activity_status', { active: true, requestId: prompt.requestId });
  event('acp_record', { acp: { seq: 2, kind: 'user', text: 'write notes', requestId: prompt.requestId } });
  event('thought', { text: 'Plan', acp: { seq: 3, kind: 'thought', offset: 0 } });
  event('thought', { text: 'Plan', acp: { seq: 3, kind: 'thought', offset: 0 } });
  event('tool_call_update', { toolCallId: 't2', text: 'Edit', acp: { seq: 4, kind: 'tool', toolCallId: 't2', title: 'Edit', status: 'pending' } });
  event('tool_call_update', { toolCallId: 't2', text: 'Edit', acp: { seq: 4, kind: 'tool', toolCallId: 't2', title: 'Edit', status: 'failed', permission: 'denied' } });
  event('text', { text: 'Done', acp: { seq: 5, kind: 'assistant', offset: 0 } });
  lines = phone.view().messages;
  assert.deepEqual(Array.from(lines, m => m.acp?.seq), [0, 1, 2, 3, 4, 5], 'the sent bubble became its record; repeats are one row');
  assert.equal(lines[2].delivery, undefined); assert.equal(lines[3].text, 'Plan'); assert.equal(lines[4].acp.permission, 'denied');
  assert.equal(reads().length, 1);
  event('send_receipt', { requestId: prompt.requestId, ok: true });
  event('turn_completed', { requestId: prompt.requestId, outcome: 'end_turn' });
  assert.equal(phone.view().messages.length, 6);
  // A record past the next position is a hole: it is not painted and the newest window is read again.
  event('text', { text: 'later', acp: { seq: 9, kind: 'assistant', offset: 0 } });
  assert.equal(phone.view().messages.length, 6);
  assert.equal(reads().length, 2);
  event('history_snapshot', { requestId: reads()[1].requestId, startIndex: 0, outcome: 'complete', turns: [
    ...[0, 1, 2, 3, 4, 5, 6, 7, 8].map(seq => ({ role: 'assistant', text: 'r' + seq, acp: { seq, kind: 'assistant', text: 'r' + seq } })),
    { role: 'assistant', text: 'later', acp: { seq: 9, kind: 'assistant', text: 'later' } },
  ] });
  assert.deepEqual(Array.from(phone.view().messages, m => m.acp?.seq), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  // Files open through the computer; only a request this phone made is answered.
  await phone.act('readFile', { requestId: 'file-0001', path: 'notes.md' });
  assert.deepEqual({ ...phone.frames.find(f => f.type === 'gb_file_read') }, { type: 'gb_file_read', requestId: 'file-0001', sessionId: 'a', path: 'notes.md' });
  event('file_result', { requestId: 'other', title: 'x', text: 'nope' });
  event('file_result', { requestId: 'file-0001', title: 'notes.md', text: '# Notes', family: 'markdown', truncated: false });
  event('file_result', { requestId: 'file-0001', title: 'notes.md', text: 'again' });
  const files = phone.notices.filter(([name]) => name === 'file').map(([, value]) => value);
  assert.equal(files.length, 1);
  assert.deepEqual({ ...files[0] }, { requestId: 'file-0001', title: 'notes.md', text: '# Notes', family: 'markdown', truncated: false });
});

test('Grok carries native records, settles the Mac copy of a send, heals another source and resolves images through the computer', async () => {
  const phone = app('grok');
  await phone.start(); phone.snapshot([row]); await phone.act('select', { ...selected, engine: 'grok' });
  const reads = () => phone.frames.filter(f => f.type === 'gb_history');
  const E = 'e'.repeat(16);
  const event = (kind, payload) => phone.frame({ type: 'gb_event', kind, sessionId: 'a', sourceDeviceId: 'm', payload });
  event('history_snapshot', { requestId: reads()[0].requestId, startIndex: 4, outcome: 'ready', historyFormat: 2,
    source: { kind: 'updates', epoch: E, revision: 400 }, turns: [
      { id: `${E}:0:0`, kind: 'user', text: 'Raise the limit' },
      { id: `${E}:100:0`, kind: 'tool_call', text: 'Read a.swift\n1 import UIKit' },
      { id: `${E}:300:0`, kind: 'text', text: 'Done.', media: [{ ref: `${E}:300:0:0`, state: 'pending', path: '/Users/dev/a.png' }] },
    ] });
  let lines = phone.view().messages;
  assert.deepEqual(Array.from(lines, m => m.grok?.kind), ['user', 'tool_call', 'text']);
  assert.deepEqual(Array.from(lines, m => m.grok?.slot), [4, 5, 6]);
  assert.equal(JSON.stringify(lines).includes('/Users/dev'), false, 'no local path reaches the paper');
  // Pending images are asked of the computer, never read locally.
  const media = phone.frames.filter(f => f.type === 'gb_history_media');
  assert.equal(media.length, 1);
  assert.deepEqual(Array.from(media[0].refs), [`${E}:300:0:0`]);
  assert.equal(media[0].sourceEpoch, E);
  event('history_media', { requestId: media[0].requestId, sourceEpoch: E, items: [{ ref: `${E}:300:0:0`, state: 'ready', url: 'https://example.test/selfhost/media/x/y', encrypted: true }] });
  assert.equal(phone.view().messages[2].grok.media[0].url, 'https://example.test/selfhost/media/x/y');
  await phone.act('grokMedia', { ref: `${E}:300:0:0` });
  assert.equal(phone.frames.filter(f => f.type === 'gb_history_media').length, 2, 'a retry asks again');
  // Live status line and streaming chunks.
  event('activity_status', { active: true, tuiPhase: 'streaming_text', label: 'Responding', startedAt: '2026-11-30T08:00:00Z' });
  assert.equal(phone.view().grokLive.label, 'Responding');
  // A send, then the Mac's own record of it: one row, not two.
  await phone.act('send', { text: 'Raise the limit', id: 'a', source: 'm', engine: 'grok' });
  const sent = phone.view().messages.at(-1);
  assert.equal(sent.text, 'Raise the limit');
  event('user', { id: `${E}:500:0`, text: 'Raise the limit' });
  lines = phone.view().messages;
  assert.equal(lines.filter(m => m.text === 'Raise the limit').length, 2, 'the earlier identical prompt stays, the bubble settled');
  assert.equal(lines.some(m => m.id === sent.id), false);
  assert.equal(lines.at(-1).grok.offset, 500);
  event('text', { id: `${E}:600:0`, text: 'Working ' });
  event('text', { id: `${E}:650:0`, text: 'on it.' });
  event('text', { id: `${E}:650:0`, text: 'on it.' });
  assert.equal(phone.view().messages.at(-1).text, 'Working on it.');
  // A record of a different source re-reads the newest window instead of painting a hole.
  const before = reads().length;
  event('text', { id: `${'f'.repeat(16)}:0:0`, text: 'rewritten' });
  assert.equal(reads().length, before + 1);
  assert.equal(phone.view().messages.some(m => m.text === 'rewritten'), false);
  event('turn_completed', {});
  assert.equal(phone.view().grokLive.active, false);
});

test('Cursor carries structured blocks, settles its own send, heals a skipped event and reads changes through the computer', async () => {
  const cursorRow = { ...row, runtimeKind: 'legacy_acp', protocol: 'acp', controllable: true, capabilityRevision: 'rev-1' };
  const phone = app('cursor');
  await phone.start(); phone.snapshot([cursorRow]); await phone.act('select', { id: 'a', source: 'm', engine: 'cursor' });
  const reads = () => phone.frames.filter(f => f.type === 'cursor_load_history');
  const epoch = '11111111-1111-4111-8111-111111111111';
  let sequence = 0;
  const event = (kind, payload, extra = {}) => phone.frame({ type: 'cursor_event', kind, sessionId: 'a', sourceDeviceId: 'm', payload,
    cursorStreamEpoch: epoch, cursorStreamSequence: ++sequence, ...extra });
  const content = (block, extra = {}) => ({ v: 1, kind: 'content', sessionId: 'a', block, ...extra });
  event('history_reconcile', { requestIds: [reads()[0].requestId], before: null, events: [
    content({ sessionUpdate: 'user_message_chunk', id: 'd:0', content: { type: 'text', text: 'Raise the limit' }, historical: true }),
    content({ sessionUpdate: 'tool_call', toolCallId: 'd:1', name: 'StrReplace', input: { path: '/project/Paging.swift', old_string: 'a', new_string: 'b\nc' } }),
    content({ sessionUpdate: 'agent_message_chunk', id: 'd:2', content: { type: 'text', text: 'Done.' }, historical: true }),
  ] });
  let lines = phone.view().messages;
  assert.deepEqual(Array.from(lines, m => [m.id, m.cursor?.kind]), [['cursor:d:0', 'user'], ['cursor:d:1', 'tool'], ['cursor:d:2', 'assistant']]);
  assert.deepEqual({ file: lines[1].cursor.toolFile, additions: lines[1].cursor.additions }, { file: 'Paging.swift', additions: 2 });
  assert.ok(!JSON.stringify(lines).includes('/project/Paging.swift'), 'the full path stays on the computer');
  const plain = value => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(phone.view().cursorLive), { todos: [], tasks: [], artifacts: [], reviewable: true });
  // The person's send settles on the computer's echo of its request ID.
  await phone.act('send', { id: 'a', source: 'm', engine: 'cursor', text: 'Now run the tests' });
  const sent = phone.frames.find(f => f.type === 'cursor_send');
  assert.equal(phone.view().messages.at(-1).delivery, 'sending');
  event('delivery', { v: 1, kind: 'delivery', sessionId: 'a', intentId: sent.requestId, state: 'acceptedByACP' }, { intentId: sent.requestId });
  assert.equal(phone.view().messages.at(-1).delivery, 'received');
  event('content', content({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Now run the tests' } }, { intentId: sent.requestId, logicalUserEcho: true }), { intentId: sent.requestId });
  lines = phone.view().messages;
  assert.equal(lines.length, 4);
  assert.deepEqual([lines[3].id, lines[3].cursor.intentId, lines[3].delivery], ['cursor:local:' + sent.requestId, sent.requestId, undefined]);
  // Live chunks of one speaker join; a replayed event is dropped.
  event('content', content({ sessionUpdate: 'tool_call', toolCallId: 'call-2', title: 'Write', input: { path: '/project/notes.md', contents: 'x\ny' } }));
  event('content', content({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All ' } }), { eventId: 'ev-1' });
  phone.frame({ type: 'cursor_event', kind: 'content', sessionId: 'a', sourceDeviceId: 'm', payload: content({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All ' } }),
    cursorStreamEpoch: epoch, cursorStreamSequence: sequence, eventId: 'ev-1' });
  event('content', content({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'green.' } }), { eventId: 'ev-2' });
  assert.equal(phone.view().messages.at(-1).text, 'All green.');
  assert.equal(phone.view().messages.at(-1).cursor.streaming, true);
  assert.equal(reads().length, 1);
  // A turn that changed files asks for the working tree's diff, read-only.
  event('delivery', { v: 1, kind: 'delivery', sessionId: 'a', intentId: sent.requestId, state: 'completed', stopReason: 'end_turn' }, { intentId: sent.requestId });
  assert.equal(phone.view().messages.at(-1).cursor.streaming, undefined);
  await flush();
  const scm = phone.frames.filter(f => f.type === 'cursor_scm_request');
  assert.deepEqual(scm.map(f => [f.operation, f.sessionId, f.sourceDeviceId, JSON.stringify(f.input)]), [['diff', 'a', 'm', '{}']]);
  phone.frame({ type: 'cursor_scm_result', sessionId: 'a', sourceDeviceId: 'm', requestId: scm[0].requestId, cursorStreamEpoch: epoch, cursorStreamSequence: ++sequence,
    result: { text: '--- a/notes.md\n+++ b/notes.md\n@@ -0,0 +1,2 @@\n+x\n+y\n', truncated: false } });
  assert.deepEqual(plain(phone.view().cursorLive.review),
    { diff: '--- a/notes.md\n+++ b/notes.md\n@@ -0,0 +1,2 @@\n+x\n+y\n', truncated: false, files: ['notes.md'], additions: 2, deletions: 0, changed: 1 });
  await phone.act('cursorReview');
  const refresh = phone.frames.filter(f => f.type === 'cursor_scm_request');
  assert.equal(refresh.length, 2);
  // The computer could not read the working tree (not a git repository): the
  // review says so instead of loading forever.
  event('request_error', { ok: false, error: 'cursor_scm_not_repository', requestId: refresh[1].requestId });
  assert.deepEqual([phone.view().cursorLive.review, phone.view().cursorLive.reviewError], [undefined, 'cursor_scm_not_repository']);
  // A follow window nobody asked for still updates the paper.
  event('history_reconcile', { events: [content({ sessionUpdate: 'agent_message_chunk', id: 'd:2', content: { type: 'text', text: 'Done, edited.' }, historical: true, replace: true })] });
  assert.equal(phone.view().messages.find(m => m.id === 'cursor:d:2').text, 'Done, edited.');
  // A skipped event re-reads the newest window; the paper stays meanwhile.
  const before = phone.view().messages.length;
  sequence += 3;
  event('activity', { v: 1, kind: 'activity', sessionId: 'a', state: 'working' });
  await flush();
  assert.equal(reads().length, 2, 'a skipped stream sequence re-reads the newest window');
  assert.equal(reads()[1].historyBefore, undefined);
  assert.equal(phone.view().messages.length, before);
  await phone.act('back');
  assert.equal(phone.view().cursorLive, undefined);
});

test('a Cursor Desktop conversation has no phone review and an unconfirmed bubble settles only on a newer Desktop record', async () => {
  const desktopRow = { ...row, runtimeKind: 'desktop', desktopCanSend: true, capabilityRevision: 'rev-1' };
  const phone = app('cursor');
  await phone.start(); phone.snapshot([desktopRow]); await phone.act('select', { id: 'a', source: 'm', engine: 'cursor' });
  const read = phone.frames.find(f => f.type === 'cursor_load_history');
  const content = (id, text) => ({ v: 1, kind: 'content', sessionId: 'a', block: { sessionUpdate: 'user_message_chunk', id, content: { type: 'text', text }, historical: true } });
  phone.frame({ type: 'cursor_event', kind: 'history_reconcile', sessionId: 'a', sourceDeviceId: 'm', payload: { requestIds: [read.requestId], before: null, events: [content('d:0', 'same words')] } });
  assert.equal(phone.view().cursorLive.reviewable, false);
  await phone.act('send', { id: 'a', source: 'm', engine: 'cursor', text: 'same words' });
  assert.equal(phone.view().messages.length, 2, 'an earlier identical record never settles a new send');
  phone.clocks.forEach(f => f());
  assert.equal(phone.view().messages.at(-1).delivery, 'unknown');
  phone.frame({ type: 'cursor_event', kind: 'history_reconcile', sessionId: 'a', sourceDeviceId: 'm', payload: { events: [content('d:0', 'same words'), content('d:1', 'same words')] } });
  assert.deepEqual(Array.from(phone.view().messages, m => m.id), ['cursor:d:0', 'cursor:d:1']);
  await phone.act('cursorReview');
  assert.ok(phone.notices.some(([name, reason]) => name === 'failed' && reason.includes('变更')), 'no review for Desktop');
  assert.equal(phone.frames.filter(f => f.type === 'cursor_scm_request').length, 0);
});

const ACP_OPTIONS = [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }];
test('an ACP permission request is a card with its command; one answer goes back by option ID and the card closes', async () => {
  const phone = app('kimi');
  await phone.start(); phone.snapshot([row]); await phone.act('select', { ...selected, engine: 'kimi' });
  const event = (kind, payload) => phone.frame({ type: 'gb_event', kind, sessionId: 'a', sourceDeviceId: 'm', payload });
  const request = { promptId: 'acp-1', title: 'Run rm -rf build', payload: { sessionId: 'a', options: ACP_OPTIONS,
    toolCall: { toolCallId: 't1', title: 'Run rm -rf build', kind: 'execute', rawInput: { command: 'rm -rf build' }, locations: [{ path: '/project/build' }] } } };
  // The catalog names the request before its details arrive: only a refusal is offered.
  phone.snapshot([{ ...row, pendingPromptId: 'acp-1', pendingPromptTitle: 'Run rm -rf build' }]);
  assert.deepEqual(Array.from(phone.view().approvals[0].buttons), ['拒绝']);
  assert.equal(phone.view().approvals[0].hint, '正在读取请求详情…');
  assert.equal(phone.view().approvals[0].detail, '', 'no "review on your computer" text: ACP has no computer-side screen');
  assert.deepEqual(Array.from(phone.view().approvals[0].fields), [], 'no lines before the details arrive');
  event('control_request', request);
  let card = phone.view().approvals[0];
  assert.equal(phone.view().approvals.length, 1);
  assert.equal(card.title, 'Run rm -rf build');
  assert.match(card.detail, /rm -rf build/); assert.match(card.detail, /\/project\/build/);
  assert.deepEqual(Array.from(card.buttons), ['仅允许这一次', '拒绝', '始终允许']);
  // Readable lines lead; the raw request stays behind them (folded on the phone).
  assert.deepEqual(JSON.parse(JSON.stringify(card.fields)), [{ kind: 'command', label: '命令', value: 'rm -rf build' }, { kind: 'file', label: '文件', value: 'build', detail: '/project/build' }]);
  assert.equal(card.enabled, true);
  assert.equal(card.hint, '', 'a complete ACP card carries no "use the computer" note');
  // The same request raises the "needs approval" signal (local notification; the computer's push uses the same rule).
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(phone.notices.filter(([name]) => name === 'signal').map(([, value]) => value))),
    [{ kind: 'needs_approval', engine: 'kimi', sessionId: 'a', title: 'Synthetic', viewing: true }]);
  await phone.act('respond', { id: card.id, index: 2 });
  assert.equal(phone.view().approvals[0].pending, true);
  await phone.act('respond', { id: card.id, index: 0 });
  const answers = phone.frames.filter(f => f.type === 'gb_control_response');
  assert.deepEqual(answers.map(f => ({ ...f, payload: { ...f.payload } })), [{ type: 'gb_control_response', sessionId: 'a', promptId: 'acp-1', allow: true, payload: { optionId: 'always' } }]);
  // A refused answer reopens the card; the resolution closes it for good.
  event('control_resolved', { promptId: 'acp-1', ok: false, reason: 'no_matching_option' });
  assert.equal(phone.view().approvals[0].pending, false);
  event('control_resolved', { promptId: 'acp-1', ok: true });
  assert.equal(phone.view().approvals.length, 0);
  event('control_request', request);
  phone.snapshot([{ ...row, pendingPromptId: 'acp-1' }]);
  assert.equal(phone.view().approvals.length, 0, 'a resolved request never returns');
  // A refusal without a reject option is still possible; the computer cancels.
  event('control_request', { ...request, promptId: 'acp-2', payload: { ...request.payload, options: [ACP_OPTIONS[0]] } });
  phone.snapshot([{ ...row, pendingPromptId: 'acp-2' }]);
  card = phone.view().approvals[0];
  assert.deepEqual(Array.from(card.buttons), ['仅允许这一次', '拒绝']);
  await phone.act('respond', { id: card.id, index: 1 });
  assert.deepEqual({ ...phone.frames.at(-1) }, { type: 'gb_control_response', sessionId: 'a', promptId: 'acp-2', allow: false });
  // A request the computer ended (turn end, stop, exit) closes the card.
  event('control_resolved', { promptId: 'acp-2', ok: true, reason: 'ended' });
  assert.equal(phone.view().approvals.length, 0);
});

test('ACP approval end to end: the computer bridge holds the agent request until the phone answers', async () => {
  const { createAcpSessions } = await import(new URL('../../packages/bridge/cc-bridge/dist/selfhost/acp-sessions.js', import.meta.url));
  const root = mkdtempSync(join(tmpdir(), 'acp-approval-'));
  const saved = { ...process.env };
  const agent = join(root, 'fake-kimi');
  writeFileSync(agent, `#!/usr/bin/env node
let buf = ""; let next = 1; const waiting = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const note = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "a", update } });
process.stdin.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) handle(JSON.parse(line)); } });
async function handle(m) {
  if (m.id !== undefined && !m.method) { waiting.get(m.id)?.(m.result); return; }
  const reply = (result) => send({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } });
  if (m.method === "session/list") return reply({ sessions: [{ sessionId: "a", cwd: process.env.FAKE_ACP_CWD, title: "Synthetic" }] });
  if (m.method === "session/load") return reply({});
  if (m.method === "session/prompt") {
    note({ sessionUpdate: "tool_call", toolCallId: "call-1", title: "Run rm -rf build", kind: "execute", status: "pending", rawInput: { command: "rm -rf build" } });
    const id = next++;
    const answer = await new Promise(r => { waiting.set(id, r); send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: "a",
      toolCall: { toolCallId: "call-1", title: "Run rm -rf build", rawInput: { command: "rm -rf build" } }, options: ${JSON.stringify(ACP_OPTIONS)} } }); });
    const outcome = answer.outcome.outcome === "selected" ? answer.outcome.optionId : "cancelled";
    note({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: outcome === "no" || outcome === "cancelled" ? "failed" : "completed" });
    note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "outcome:" + outcome } });
    return reply({ stopReason: "end_turn" });
  }
  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unknown" } });
}
`, { mode: 0o755 });
  mkdirSync(join(root, 'work'));
  process.env.NEXTING_KIMI_BIN = agent; process.env.FAKE_ACP_CWD = join(root, 'work');
  const phone = app('kimi');
  // The computer: catalog rows carry the pending request, as acp-bridge.ts sends them.
  let sessions;
  const catalog = async () => phone.snapshot((await sessions.list()).map(r => ({ ...r, ...sessions.pendingFor(r.sessionId), sourceDeviceId: 'm' })));
  const { sessionOwnership } = await import(new URL('../../packages/bridge/cc-bridge/dist/session-ownership.js', import.meta.url));
  const ownership = sessionOwnership('kimi', 'fixture', 'm', root);
  ownership.created('a');
  sessions = createAcpSessions('kimi', frame => phone.frame({ ...frame, sourceDeviceId: 'm' }), () => { void catalog(); }, { log: () => {}, ownership });
  let forwarded = 0;
  const work = [];
  const pump = () => { while (forwarded < phone.frames.length) work.push(sessions.dispatch(phone.frames[forwarded++])); };
  const until = async (check, label) => { for (let i = 0; i < 400 && !check(); i++) { pump(); await new Promise(r => setTimeout(r, 20)); } assert.ok(check(), label); };
  try {
    await phone.start(); await catalog();
    await phone.act('select', { id: 'a', source: 'm', engine: 'kimi' });
    await until(() => phone.view().historyLoaded, 'history read');
    await phone.act('send', { id: 'a', source: 'm', engine: 'kimi', text: 'clean' });
    await until(() => phone.view().approvals.length === 1 && phone.view().approvals[0].buttons.length === 3, 'approval card');
    const card = phone.view().approvals[0];
    assert.equal(card.title, 'Run rm -rf build'); assert.match(card.detail, /rm -rf build/);
    const tool = () => phone.view().messages.find(m => m.acp?.toolCallId === 'call-1')?.acp;
    assert.equal(tool()?.permission, 'pending');
    await phone.act('respond', { id: card.id, index: 0 });
    await until(() => phone.view().messages.some(m => m.text === 'outcome:once'), 'agent received the phone choice');
    assert.equal(phone.view().approvals.length, 0);
    assert.equal(tool().status, 'completed'); assert.equal(tool().permission, undefined);
    await Promise.all(work);
    assert.equal(sessions.pendingFor('a'), undefined);
  } finally { sessions.stop(); process.env = saved; rmSync(root, { recursive: true, force: true }); }
});

test('an ACP agent error is a readable row on the paper, not only a status', async () => {
  // Real run (Pi with its model gateway down): the computer sent a readable
  // error, then the turn-end history read (which has no error records, and
  // where Pi keeps two unanswered prompts as one record) wiped it; the phone
  // only said the agent ended with an error.
  const phone=app('pi');await phone.start();phone.snapshot([row]);await phone.act('select',{...selected,engine:'pi'});
  const reads=()=>phone.frames.filter(f=>f.type==='gb_history');
  const event=(kind,payload)=>phone.frame({type:'gb_event',kind,sessionId:'a',sourceDeviceId:'m',payload});
  event('history_snapshot',{requestId:reads()[0].requestId,startIndex:0,outcome:'complete',turns:[{role:'user',text:'hello',acp:{seq:0,kind:'user',text:'hello'}}]});await flush();
  event('acp_record',{acp:{seq:1,kind:'user',text:'again'}});
  const reason='模型请求失败，请在电脑上检查模型配置和登录状态。';
  event('error',{requestId:'r1',text:reason,error:'acp_provider_request_failed'});await flush();
  assert.deepEqual(Array.from(phone.view().messages,m=>[m.role,m.text]),[['user','hello'],['user','again'],['error',reason]]);
  await phone.act('refresh');await flush();
  event('history_snapshot',{requestId:reads().at(-1).requestId,startIndex:0,outcome:'complete',turns:[{role:'user',text:'hello again',acp:{seq:0,kind:'user',text:'hello again'}}]});await flush();
  assert.deepEqual(Array.from(phone.view().messages,m=>[m.role,m.text]),[['user','hello again'],['error',reason]],'the history read keeps the error row');
  // Once the agent answers a later prompt, that stale error is not carried below it.
  await phone.act('refresh');await flush();
  event('history_snapshot',{requestId:reads().at(-1).requestId,startIndex:0,outcome:'complete',turns:[{role:'user',text:'hello again',acp:{seq:0,kind:'user',text:'hello again'}},
    {role:'user',text:'third',acp:{seq:1,kind:'user',text:'third'}},{role:'assistant',text:'hi',acp:{seq:2,kind:'assistant',text:'hi'}}]});await flush();
  assert.deepEqual(Array.from(phone.view().messages,m=>m.role),['user','user','assistant']);
});

test('a Codex draft without a supported host stays editable and makes no create call', async () => {
  const phone = app('codex');
  await phone.start();
  phone.snapshot([]);
  for (const hostTarget of [undefined, 'managed_pty', 'other']) {
    await phone.act('create', { engine: 'codex', cwd: '/project', text: 'first', hostTarget });
    assert.equal(phone.pending(), undefined);
    assert.equal(phone.view().canCreate, true);
  }
  assert.equal(phone.notices.filter(([name]) => name === 'creationFailed').length, 3);
});
