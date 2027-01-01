import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';

const observer = resolve('native/linux/bin/terminal-observer');

function sample(line: string) {
 const value = JSON.parse(line);
 assert.equal(value.type, 'osObservation');
 assert.equal(value.osOwner, 'uid:' + process.getuid!());
 assert.match(value.osSession, /^[A-Za-z0-9-]+-[1-9][0-9]*$/);
 assert.equal(value.available, true, 'requires a local active graphical session owned by the test user');
 assert(['locked', 'unlocked'].includes(value.lock), 'logind desktop lock evidence unavailable');
 assert.match(value.revision, /^[1-9][0-9]*$/);
 assert.equal(typeof value.transition, 'boolean');
 assert.match(value.observedMonotonicNs, /^[1-9][0-9]*$/);
 const age = process.hrtime.bigint() - BigInt(value.observedMonotonicNs);
 assert(age >= 0n && age < 1000000000n, 'observation must use the host monotonic clock');
 return {
  session: String(value.osSession),
  lock: String(value.lock),
  revision: BigInt(value.revision),
  observed: BigInt(value.observedMonotonicNs),
 };
}

test('Linux session observer follows the system logind endpoint and exits with its owning pipe', {
 skip: process.platform !== 'linux',
 timeout: 8000,
}, async () => {
 const child = spawn(observer, [], {
  env: {...process.env, DBUS_SYSTEM_BUS_ADDRESS: 'unix:path=/no-nexting-test-bus-here'},
  stdio: ['pipe', 'pipe', 'pipe'],
 });
 const closed = once(child, 'close');
 const read = createInterface({input: child.stdout});
 try {
  const samples = read[Symbol.asyncIterator]();
  const one = await samples.next();
  assert.equal(one.done, false);
  const before = sample(one.value);
  assert.equal(before.revision, 1n);
  const two = await samples.next();
  assert.equal(two.done, false);
  const after = sample(two.value);
  assert.equal(after.session, before.session);
  assert.equal(after.revision, 2n);
  assert(after.observed > before.observed);
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  console.log('logind_observation', JSON.stringify({session: after.session, lock: after.lock}));
 } finally {
  read.close();
  if (child.exitCode === null && child.signalCode === null) child.kill();
  await closed;
 }
});
