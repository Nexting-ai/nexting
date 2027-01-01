// Run only after MSVC build + cc-bridge build, on an explicitly authorized Windows host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// cc-bridge sits next to this folder or below packages/bridge/.
const bridge = [new URL('../../cc-bridge/', import.meta.url), new URL('../../../../../packages/bridge/cc-bridge/', import.meta.url)]
  .find(folder => existsSync(new URL('dist/kimi/windows-process-scope.js', folder)));
const { windowsStartup, validWindowsReceipt } = bridge ? await import(new URL('dist/kimi/windows-process-scope.js', bridge)) : {};
const { createWindowsJobScope } = bridge ? await import(new URL('dist/platform/windows-job-scope.js', bridge)) : {};
const helper = fileURLToPath(new URL('../out/nexting-device-process.exe', import.meta.url));
const fixture = fileURLToPath(new URL('./tree.mjs', import.meta.url));
const skip = process.platform !== 'win32' ? 'Windows only' : !bridge && 'cc-bridge with the process scope is not built';
const windows = { skip, timeout: 15000 };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(predicate) {
  const deadline = Date.now() + 7000;
  while (!predicate()) { assert.ok(Date.now() < deadline, 'bounded native wait expired'); await new Promise(r => setTimeout(r, 20)); }
}
test('adapter verifies the native Windows Job receipt', windows, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'native-receipt-'));
  const scope = createWindowsJobScope({
    helper, command: process.execPath, cwd: directory, env: process.env,
    args: ['-e', 'process.stdout.write("ready"); setInterval(()=>{}, 1000)'],
    onTargetExit() {},
  });
  let output = '';
  scope.child.stdout.on('data', value => { output += value.toString(); });
  scope.child.stderr.resume();
  try {
    await until(() => output === 'ready');
    await scope.stop();
    assert.equal(scope.child.exitCode, 0);
  } finally {
    try { await scope.stop(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  }
});
test('native startup preserves Unicode cwd and quoted argv', windows, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kimi 空 格-')), nonce = randomBytes(32).toString('hex');
  const receipt = join(directory, 'receipt.json'), args = ['空 格', 'quote"value', 'trailing\\', '😀'];
  const child = spawn(helper, ['--stdio-v1', receipt, String(process.pid), join(directory, 'stop'), nonce], { stdio: ['pipe', 'pipe', 'pipe'], detached: true, windowsHide: true });
  const exited = once(child, 'exit'), closed = once(child, 'close'); let output = '';
  child.stdout.on('data', value => { output += value; }); child.stderr.resume(); child.stdin.on('error', () => {});
  try {
    child.stdin.write(windowsStartup(process.execPath, directory, ['-e', 'console.log(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(1)}))', ...args]));
    assert.equal((await exited)[0], 0);
    await closed;
    assert.deepEqual(JSON.parse(output), { cwd: directory, args });
    assert.ok(validWindowsReceipt(JSON.parse(readFileSync(receipt, 'utf8')), nonce));
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; }
    rmSync(directory, { recursive: true, force: true });
  }
});
test('invalid parent fails before any target starts', windows, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kimi-native-parent-reject-')), nonce = randomBytes(32).toString('hex');
  const receipt = join(directory, 'receipt.json');
  const child = spawn(helper, ['--stdio-v1', receipt, '0', join(directory, 'stop'), nonce], { stdio: ['pipe', 'ignore', 'ignore'], detached: true, windowsHide: true });
  const exited = once(child, 'exit'); child.stdin.on('error', () => {});
  try {
    child.stdin.write(windowsStartup(process.execPath, directory, [fixture, directory]));
    assert.equal((await exited)[0], 0);
    const result = JSON.parse(readFileSync(receipt, 'utf8'));
    assert.ok(validWindowsReceipt(result, nonce)); assert.equal(result.spawnError, true);
    assert.equal(existsSync(join(directory, 'root.pid')), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; }
    rmSync(directory, { recursive: true, force: true });
  }
});
for (const scenario of ['eof', 'exit', 'blocked']) test(`native Job removes descendants: ${scenario}`, windows, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kimi-native-')), nonce = randomBytes(32).toString('hex');
  const receipt = join(directory, 'receipt.json'), stop = join(directory, 'stop');
  const child = spawn(helper, ['--stdio-v1', receipt, String(process.pid), stop, nonce], { stdio: ['pipe', 'pipe', 'pipe'], detached: true, windowsHide: true });
  child.stdin.on('error', () => {}); child.stdout.resume(); child.stderr.resume();
  const exited = once(child, 'exit');
  try {
    child.stdin.write(windowsStartup(process.execPath, directory, [fixture, directory, 'root', scenario]));
    await until(() => existsSync(join(directory, 'leaf.pid')));
    const pids = ['root', 'tool', 'leaf'].map(role => Number(readFileSync(join(directory, `${role}.pid`), 'utf8')));
    assert.ok(pids.every(alive));
    if (scenario === 'eof') child.stdin.end();
    else if (scenario === 'exit') child.stdin.write('exit\n');
    else { child.stdin.write(Buffer.alloc(8 * 1024 * 1024)); writeFileSync(stop, '', { flag: 'wx' }); }
    assert.equal((await exited)[0], 0);
    assert.ok(validWindowsReceipt(JSON.parse(readFileSync(receipt, 'utf8')), nonce));
    assert.ok(pids.every(pid => !alive(pid)), 'must be empty before fixture cleanup');
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; }
    rmSync(directory, { recursive: true, force: true });
  }
});
test('parent death during blocked stdin still cleans native Job', windows, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kimi-native-parent-')), nonce = randomBytes(32).toString('hex');
  const parent = spawn(process.execPath, [fileURLToPath(new URL('./parent.mjs', import.meta.url)), helper, directory, fixture, nonce], { stdio: 'ignore' });
  const exited = once(parent, 'exit');
  try {
    await until(() => existsSync(join(directory, 'leaf.pid')));
    const pids = ['root', 'tool', 'leaf'].map(role => Number(readFileSync(join(directory, `${role}.pid`), 'utf8')));
    parent.kill(); await exited;
    await until(() => existsSync(join(directory, 'receipt.json')));
    assert.ok(validWindowsReceipt(JSON.parse(readFileSync(join(directory, 'receipt.json'), 'utf8')), nonce));
    await until(() => pids.every(pid => !alive(pid)));
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) { parent.kill(); await exited; }
    // The helper's parent HANDLE, not this test's cleanup, must retire the Job.
    await until(() => !existsSync(join(directory, 'helper.pid')) || !alive(Number(readFileSync(join(directory, 'helper.pid'), 'utf8'))));
    rmSync(directory, { recursive: true, force: true });
  }
});
test('legacy Harness mode retains startup and completion ABI with NUL stdin', windows, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kimi-native-legacy-')), receipt = join(directory, 'legacy.json');
  const child = spawn(helper, [receipt], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit'); child.stdout.resume(); child.stderr.resume(); child.stdin.on('error', () => {});
  try {
    child.stdin.write(windowsStartup(process.execPath, directory, ['-e', 'process.stdin.on("end",()=>process.exit(0));process.stdin.resume()']));
    assert.equal((await exited)[0], 0);
    assert.deepEqual(JSON.parse(readFileSync(receipt, 'utf8')), { spawnError: false, exitCode: 0 });
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; }
    rmSync(directory, { recursive: true, force: true });
  }
});
