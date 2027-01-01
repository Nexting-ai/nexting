import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostRuntime } from '../src/host.js';
import { decodeSnapshot } from '../src/runtime.js';
test('controlled host serializes output/resize/capture and normalizes split UTF8 + OSC52',async()=>{
  const replies: Uint8Array[]=[];const host=createHostRuntime({cols:20,rows:6,scrollback:8},x=>replies.push(x));
  try {
    const bytes=new TextEncoder().encode('中文\x1b]52;c;abc\x07safe');
    const one=host.write(bytes.slice(0,2)),two=host.write(bytes.slice(2));const resized=host.resize(24,8);const snap=host.snapshot();
    assert.equal((await one).bytes.length,0);assert.equal(new TextDecoder().decode((await two).bytes),'中文safe');await resized;
    const snapshot=await snap;assert.equal(snapshot.cutOffset,'10');assert.equal(snapshot.cols,24);assert.equal(snapshot.rows,8);
    assert.equal(decodeSnapshot(snapshot.json).engine,'6.0.0');
    await host.write(new TextEncoder().encode('\x1b[6n'));assert.equal(replies.length,1);
    assert.equal('terminal' in host,false);assert.equal('loadAddon' in host,false);
  }finally{host.dispose();}
});
test('snapshot version is validated and a failed budget cannot trim the host',async()=>{
  const host=createHostRuntime({cols:20,rows:6,scrollback:20},()=>{});
  try {await host.write(new TextEncoder().encode('line\r\n'.repeat(40)));const before=await host.snapshot();
    await assert.rejects(host.snapshot(10),/current_screen_exceeds_snapshot_budget/);assert.deepEqual(await host.snapshot(),before);
    const changed=JSON.parse(before.json);changed.engine='6.1.0';assert.throws(()=>decodeSnapshot(JSON.stringify(changed)),/snapshot_version_mismatch/);
  }finally{host.dispose();}
});
test('dispose rejects both queued and in-flight writes rather than hanging',async()=>{
  const host=createHostRuntime({cols:20,rows:6},()=>{});
  const work=host.write(new TextEncoder().encode('x'.repeat(100000)));
  await Promise.resolve();host.dispose();
  await assert.rejects(work,/runtime_closed/);await assert.rejects(host.snapshot(),/runtime_closed/);
});
test('the private ABI, policy and executable distributions remain byte-bound',async()=>{
  const {readFile}=await import('node:fs/promises');const {createHash}=await import('node:crypto');
  const pins=JSON.parse(await readFile(new URL('../fixtures/distribution-sha256.json',import.meta.url),'utf8')) as Record<string,string>;
  for(const [path,hash] of Object.entries(pins)) assert.equal(createHash('sha256').update(await readFile(new URL('../'+path,import.meta.url))).digest('hex'),hash,path);
});
