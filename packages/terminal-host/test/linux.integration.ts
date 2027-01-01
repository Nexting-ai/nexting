import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {BackendSession, Exit} from '../src/backend.js';
import {LinuxBackend} from '../src/linux.js';
import {incarnation, NativeIdentityHelper} from '../src/process-identity.js';
import {terminalLines, verifyNativeWire} from './native-wire-fixture.js';

const native = resolve('native/linux/bin');
const helper = new NativeIdentityHelper(join(native, 'proc-session'), 'pidfd');
const linuxOnly = {skip: process.platform !== 'linux', timeout: 25000};

async function until(predicate: () => boolean, detail: string, ms = 5000) {
 const deadline = performance.now() + ms;
 while (!predicate()) {
  if (performance.now() >= deadline) throw Error(detail);
  await delay(20);
 }
}

test('Linux PTY does not run local shell code before manager enrollment', linuxOnly, async () => {
 const home = await mkdtemp(join(tmpdir(), 'ntl-home-'));
 let session: BackendSession | undefined;
 let output = '';
 try {
  session = await new LinuxBackend({nativeDirectory: native, isolatedTest: {home}})
   .create({cols: 80, rows: 24}, {output: b => {output += Buffer.from(b).toString();}, exit() {}});
  const enrolled = await helper.scan(session.pid, performance.now() + 1000);
  assert.equal(enrolled.complete, true);
  assert.deepEqual(enrolled.members.map(member => member.pid), [session.pid]);
  await delay(100);
  assert.equal(output, '');
  const stopped = await session.stop();
  assert.equal(stopped.confirmed, true, stopped.reason);
  assert.equal(output, '');
 } finally {
  if (session) assert.equal((await session.stop()).confirmed, true);
  await rm(home, {recursive: true, force: true});
 }
});

test('Linux PTY input, resize, final output, owned descendants and unrelated PTY isolation', linuxOnly, async () => {
 const home = await mkdtemp(join(tmpdir(), 'ntl-home-'));
 const backend = new LinuxBackend({nativeDirectory: native, isolatedTest: {home}});
 let session: BackendSession | undefined, sentinel: BackendSession | undefined;
 let output = '', outputAtExit = '', sentinelOutput = '';
 let exit: Exit | undefined;
 try {
  session = await backend.create({cols: 80, rows: 24}, {
   output: b => {output += Buffer.from(b).toString();},
   exit: result => {exit = result; outputAtExit = output;},
  });
  sentinel = await backend.create({cols: 80, rows: 24}, {
   output: b => {sentinelOutput += Buffer.from(b).toString();}, exit() {},
  });
  const sentinelBefore = await helper.inspect(sentinel.pid, performance.now() + 1000);
  assert(!('error' in sentinelBefore));
  const stale = await helper.signal({...sentinelBefore, birthSec: sentinelBefore.birthSec + 1}, 15, performance.now() + 1000);
  assert.notEqual(stale.error, 0, 'helper must reject a mismatched incarnation before signaling');
  await session.activate();
  await sentinel.activate();
  await until(() => output.includes('TEST>') && sentinelOutput.includes('TEST>'), 'shells did not start');
  await session.resize({cols: 123, rows: 47});
  await session.write(Buffer.from("stty size; printf '%s%s\\n' NATIVE_ INPUT\r"));
  await until(() => {
   const lines = terminalLines(output);
   return lines.includes('47 123') && lines.includes('NATIVE_INPUT');
  }, 'native input or size not observed');

  const script = join(home, 'child.sh');
  // Background output can arrive after the interactive prompt has already
  // been repainted. Start the fixture marker on its own line.
  await writeFile(script, "#!/bin/bash\ntrap '' TERM HUP\nprintf '\\n%s\\n' CHILD_READY\nwhile :; do /bin/sleep 1; done\n", {mode: 0o700});
  await session.write(Buffer.from("/bin/bash ./child.sh &\r"));
  await until(() => terminalLines(output).includes('CHILD_READY'), 'owned child did not start').catch(error => {
   throw Error('Owned child readiness transcript: ' + JSON.stringify(output.slice(-768)), {cause: error});
  });
  const members = await helper.scan(session.pid, performance.now() + 1000);
  assert.equal(members.complete, true);
  assert(members.members.length >= 3);
  assert(members.members.every(member => member.sid === session!.pid && member.uid === process.getuid!()));

  await session.write(Buffer.from("printf '%s%s\\n' FINAL_ OUTPUT; disown -h %1; exit\r"));
  await until(() => exit !== undefined, 'drained shell exit not observed');
  assert.equal(exit!.exitCode, 0);
  assert.notEqual(exit!.outputComplete, false);
  assert(terminalLines(outputAtExit).includes('FINAL_OUTPUT'));
  assert.doesNotMatch(outputAtExit, /__NEXTING_DRAIN_/);
  const stopped = await session.stop();
  assert.equal(stopped.confirmed, true, stopped.reason);
  assert.equal(stopped.reason, 'observed_stable_empty');
  assert.deepEqual(await helper.scan(session.pid, performance.now() + 1000), {complete: true, members: []});

  const sentinelAfter = await helper.inspect(sentinel.pid, performance.now() + 1000);
  assert(!('error' in sentinelAfter));
  assert.equal(incarnation(sentinelAfter), incarnation(sentinelBefore));
  await sentinel.write(Buffer.from("printf '%s%s\\n' SENTINEL_ ALIVE\r"));
  await until(() => terminalLines(sentinelOutput).includes('SENTINEL_ALIVE'), 'unrelated PTY no longer responds');
 } finally {
  const receipts = await Promise.all([session?.stop(), sentinel?.stop()]);
  await rm(home, {recursive: true, force: true});
  for (const receipt of receipts) if (receipt) assert.equal(receipt.confirmed, true, receipt.reason);
 }
});

test('Linux manager snapshots, reconnects, resizes and drains a real PTY using synthetic admitted context', linuxOnly, async () => {
 const home = await mkdtemp(join(tmpdir(), 'ntl-manager-'));
 try {
  await verifyNativeWire(new LinuxBackend({nativeDirectory: native, isolatedTest: {home}}));
 } finally {
  await rm(home, {recursive: true, force: true});
 }
});
