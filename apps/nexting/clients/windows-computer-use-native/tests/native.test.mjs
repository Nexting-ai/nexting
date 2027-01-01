import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const executable = fileURLToPath(new URL('../out/nexting-computer-use.exe', import.meta.url));
const fixtureExecutable = fileURLToPath(new URL('../out/app-control-fixture.exe', import.meta.url));
test('the native worker and owned fixture have been built', { skip: process.platform !== 'win32' }, () => {
  assert.ok(existsSync(executable), 'build the current native worker');
  assert.ok(existsSync(fixtureExecutable), 'build the owned fixture');
});

export function worker() {
  const child = spawn(executable, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let next = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line); const done = pending.get(message.id);
    if (done) { pending.delete(message.id); done(message); }
  });
  child.stderr.resume();
  return { child, request: (op, fields = {}) => new Promise(resolve => {
    const id = String(++next); pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ v: 1, id, op, ...fields }) + '\n');
  }), close: async () => { const exited = new Promise(resolve => child.once('exit', resolve)); child.stdin.end(); await exited; } };
}

for (const mode of ['deep', 'wide']) test(`capture reports ${mode} traversal truncation even when query matches no rows`, {
  skip: process.platform !== 'win32' || !existsSync(executable), timeout: 30000,
}, async () => {
  const app = spawn(fixtureExecutable, [mode], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  await new Promise(resolve => createInterface({ input: app.stdout }).once('line', resolve));
  const port = worker();
  try {
    const listed = await port.request('app_targets', { app: String(app.pid) });
    const target = listed.targets.find(t => t.kind === 'window');
    assert.equal((await port.request('app_begin', { sessionId: 'truncation', targetId: target.targetId })).ok, true);
    const captured = await port.request('app_capture', { sessionId: 'truncation', query: 'never-matches-fixture-control' });
    assert.equal(captured.ok, true, JSON.stringify(captured));
    assert.equal(captured.frame.elements.length, 0);
    assert.equal(captured.frame.truncated, true, `${mode} traversal must disclose omitted elements`);
  } finally { app.stdin.end(); app.kill(); await port.close(); }
});

test('native observation and session expire on the monotonic clock', {
  skip: process.platform !== 'win32' || !existsSync(executable) || !process.env.NEXTING_UIA_EXPIRY_FIXTURE, timeout: 70000,
}, async () => {
  const app = spawn(fixtureExecutable, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  await new Promise(resolve => createInterface({ input: app.stdout }).once('line', resolve));
  const port = worker();
  try {
    const listed = await port.request('app_targets', { app: String(app.pid) });
    const target = listed.targets.find(t => t.kind === 'window');
    assert.equal((await port.request('app_begin', { sessionId: 'expires', targetId: target.targetId, maxSeconds: 60 })).ok, true);
    const { frame } = await port.request('app_capture', { sessionId: 'expires' });
    await new Promise(resolve => setTimeout(resolve, 30500));
    assert.equal((await port.request('app_act', { sessionId: 'expires', frameId: frame.frameId, epoch: 1,
      actions: [{ kind: 'press', elementId: frame.elements.find(e => e.automationId === '103').elementId, action: 'invoke' }] })).error, 'frame_stale');
    await new Promise(resolve => setTimeout(resolve, 30500));
    assert.equal((await port.request('app_hello')).activeSessionId, null);
    assert.equal((await port.request('app_capture', { sessionId: 'expires' })).error, 'owner_mismatch');
  } finally { app.stdin.end(); app.kill(); await port.close(); }
});

test('owned background app: text, toggle, selection, invoke, window image, stale refs and owner gates', {
  skip: process.platform !== 'win32' || !existsSync(executable), timeout: 45000,
}, async () => {
  const app = spawn(fixtureExecutable, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: app.stdout });
  const ready = await new Promise(resolve => lines.once('line', line => resolve(JSON.parse(line))));
  const port = worker();
  const request = (op, fields = {}) => port.request(op, { sessionId: 'session-1', ...fields });
  try {
    assert.equal((await request('app_begin', { targetId: 'unknown' })).error, 'target_not_listed');
    const listed = await request('app_targets', { app: String(app.pid) });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    const target = listed.targets.find(t => t.kind === 'window' && t.title === 'Nexting owned UIA fixture');
    assert.ok(target, JSON.stringify(listed));
    assert.equal((await request('app_begin', { targetId: target.targetId, maxSeconds: 60 })).ok, true);
    assert.equal((await request('app_capture', { sessionId: 'other' })).error, 'owner_mismatch');
    const capture = async () => {
      const value = await request('app_capture'); assert.equal(value.ok, true, JSON.stringify(value)); return value.frame;
    };
    let frame = await capture();
    assert.ok(!JSON.stringify(frame).includes('fixture-secret'));
    const act = (f, action) => request('app_act', { frameId: f.frameId, epoch: f.epoch, actions: [action] });
    const protectedField = frame.elements.find(e => e.automationId === '105');
    assert.equal(protectedField.settable, false); assert.deepEqual(protectedField.actions, []);
    assert.equal((await act(frame, { kind: 'set_value', elementId: protectedField.elementId, value: 'forbidden' })).error, 'element_not_observed');
    frame = await capture();
    const disabled = frame.elements.find(e => e.automationId === '106');
    assert.deepEqual(disabled.actions, []); assert.equal(disabled.enabled, false);
    const edit = frame.elements.find(e => e.automationId === '101');
    assert.equal(edit?.settable, true, JSON.stringify(frame));
    assert.equal((await act(frame, { kind: 'set_value', elementId: edit.elementId, value: 'Background 中文' })).ok, true);
    assert.equal((await act(frame, { kind: 'set_value', elementId: edit.elementId, value: 'Replay' })).error, 'frame_stale');
    frame = await capture();
    assert.equal(frame.elements.find(e => e.automationId === '101').value, 'Background 中文');
    let checkbox = frame.elements.find(e => e.automationId === '102');
    assert.ok(checkbox.actions.includes('toggle'));
    assert.equal(checkbox.toggleState, 0);
    const changeToggle = async () => { const changed = new Promise(resolve => lines.once('line', resolve)); app.stdin.write('toggle\n'); await changed; };
    await changeToggle();
    assert.equal((await act(frame, { kind: 'press', elementId: checkbox.elementId, action: 'toggle' })).error, 'element_changed');
    await changeToggle(); frame = await capture(); checkbox = frame.elements.find(e => e.automationId === '102');
    const rename = async () => { const changed = new Promise(resolve => lines.once('line', resolve)); app.stdin.write('rename\n'); await changed; };
    await rename();
    assert.equal((await act(frame, { kind: 'press', elementId: checkbox.elementId, action: 'toggle' })).error, 'element_changed');
    await rename(); frame = await capture(); checkbox = frame.elements.find(e => e.automationId === '102');
    assert.equal((await act(frame, { kind: 'press', elementId: checkbox.elementId, action: 'toggle' })).ok, true);
    frame = await capture();
    assert.equal(frame.elements.find(e => e.automationId === '102').toggleState, 1);
    const option = frame.elements.find(e => e.title === 'Second option' && e.actions.includes('select'));
    assert.ok(option, JSON.stringify(frame));
    assert.equal((await act(frame, { kind: 'press', elementId: option.elementId, action: 'select' })).ok, true);
    frame = await capture();
    assert.equal(frame.elements.find(e => e.title === 'Second option').selected, true);
    let slider=frame.elements.find(e=>e.automationId==='107');assert.ok(slider.actions.includes('increment'), JSON.stringify(slider));
    assert.equal(slider.range.value,25);
    assert.equal((await act(frame,{kind:'press',elementId:slider.elementId,action:'increment'})).ok,true);
    frame=await capture();slider=frame.elements.find(e=>e.automationId==='107');assert.ok(slider.range.value>25);
    assert.equal((await act(frame,{kind:'press',elementId:slider.elementId,action:'decrement'})).ok,true);
    frame=await capture();assert.equal(frame.elements.find(e=>e.automationId==='107').range.value,25);
    const button = frame.elements.find(e => e.automationId === '103');
    const receiptPromise = new Promise(resolve => lines.once('line', line => resolve(JSON.parse(line))));
    assert.equal((await act(frame, { kind: 'press', elementId: button.elementId, action: 'invoke' })).ok, true);
    const receipt = await receiptPromise;
    assert.equal(receipt.text, 'Background 中文'); assert.equal(receipt.checked, true); assert.equal(receipt.selection, 1);
    assert.equal(receipt.foreground, ready.foreground, 'UIA did not activate the fixture');
    assert.deepEqual(receipt.pointer, ready.pointer, 'UIA did not move the physical pointer');
    const screenshot = await request('app_capture', { screenshot: true, maxEdge: 800 });
    assert.equal(screenshot.ok, true); assert.ok(screenshot.frame.jpegBase64, JSON.stringify(screenshot));
    assert.equal(Buffer.from(screenshot.frame.jpegBase64, 'base64').subarray(0, 2).toString('hex'), 'ffd8');
    assert.ok(screenshot.frame.width <= 800 && screenshot.frame.height <= 800);
    assert.equal((await request('app_end')).state.phase, 'ended');
    assert.equal((await request('app_hello')).activeSessionId, null);
    assert.equal((await request('app_begin', { targetId: target.targetId, maxSeconds: 59 })).error, 'invalid_duration');
    assert.equal((await request('app_begin', { targetId: target.targetId, maxSeconds: 60 })).ok, true);
    const appExited = new Promise(resolve => app.once('exit', resolve)); app.stdin.end(); await appExited;
    assert.equal((await request('app_capture')).error, 'target_changed');
    assert.equal((await request('app_end')).ok, true, 'a vanished target can always end');
  } finally { app.stdin.end(); await port.close(); app.kill(); }
});
