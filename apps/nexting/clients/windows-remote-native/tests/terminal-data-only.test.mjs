import {spawn} from 'node:child_process';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
const executable=fileURLToPath(new URL('../out/nexting-remote-native.exe',import.meta.url));
const identity={accountId:'synthetic-account',sessionId:'00000000-0000-4000-8000-000000000001',generation:'synthetic-generation'};
function worker(){const child=spawn(executable,['--serve'],{windowsHide:true,stdio:['pipe','pipe','pipe']});const events=[];let buffer='',seq=0;child.stderr.resume();child.stdin.on('error',()=>{});child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>{buffer+=chunk;let i;while((i=buffer.indexOf('\n'))>=0){events.push(JSON.parse(buffer.slice(0,i)));buffer=buffer.slice(i+1);}});const exited=new Promise(resolve=>child.on('close',code=>resolve(code)));return{child,events,exited,send(type,fields={}){const requestId=`r${++seq}`;child.stdin.write(JSON.stringify({version:1,...identity,type,requestId,...fields})+'\n');return requestId;},async wait(predicate){const until=Date.now()+12000;while(Date.now()<until){const value=events.find(predicate);if(value)return value;await new Promise(r=>setTimeout(r,10));}throw Error('worker_event_deadline');}};}
test('terminal host produces bundled data-channel SDP without capture/audio/input', { skip: process.platform !== 'win32' }, async () => {
  const w = worker();
  try {
    w.send('peer.create', { role: 'host', purpose: 'terminal', hostId: 'host1', iceServers: [] });
    await w.wait(e => e.type === 'peer.created');
    w.send('peer.offer');
    const offer = await w.wait(e => e.type === 'peer.description');
    const lines = offer.sdp.split(/\r?\n/);
    const media = lines.filter(line => line.startsWith('m='));
    assert.equal(media.length, 1, 'the offer must describe exactly one media section');
    assert.ok(media[0].startsWith('m=application '), 'the media section must be a data channel');
    assert.ok(lines.some(line => /^a=group:BUNDLE \S/.test(line)), 'the offer must negotiate BUNDLE');
    assert.ok(!w.events.some(e => ['peer.media', 'peer.audio', 'peer.inputConfigured', 'peer.clipboard'].includes(e.type)));
    w.send('peer.close');
    assert.equal(await w.exited, 0);
  } finally {
    w.child.kill();
  }
});
test('terminal rejects every screen capability before creating capture',{skip:process.platform!=='win32'},async()=>{for(const extra of [{capture:{fps:15}},{input:{inputEpoch:1,inputApproved:true}},{audio:false},{clipboard:false}]){const w=worker();try{w.send('peer.create',{role:'host',purpose:'terminal',hostId:'host1',iceServers:[],...extra});assert.equal(await w.exited,2);assert.ok(!w.events.some(e=>e.type==='peer.created'));}finally{w.child.kill();}}});
