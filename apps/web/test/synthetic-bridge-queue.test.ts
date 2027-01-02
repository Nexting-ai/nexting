import assert from 'node:assert/strict';
import { test } from 'node:test';
import { syntheticBridgeQueue } from './helpers/synthetic-bridge-queue.js';

test('closing drains an active reply and queued work before disposal', async () => {
  const order: string[] = [];
  const jobs = syntheticBridgeQueue();
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  let started = () => {};
  const running = new Promise<void>(resolve => { started = resolve; });
  jobs.enqueue(async () => { started(); await pending; order.push('released'); });
  jobs.enqueue(async () => { order.push('queued'); });
  await running;
  await jobs.close(() => {
    release();
    jobs.enqueue(async () => { order.push('late'); });
  }, async () => { order.push('disposed'); });
  assert.deepEqual(order, ['released', 'queued', 'disposed']);
});

test('a last bridge error fails the test after cleanup and does not stall later jobs', async () => {
  const jobs = syntheticBridgeQueue();
  const order: string[] = [];
  jobs.enqueue(async () => { throw new Error('reply refused'); });
  jobs.enqueue(async () => { order.push('next'); });
  await assert.rejects(jobs.close(() => {}, async () => { order.push('disposed'); }),
    /Synthetic bridge failures/);
  assert.deepEqual(jobs.failures, ['reply refused']);
  assert.deepEqual(order, ['next', 'disposed']);
});

test('drain waits for accepted work and leaves the bridge open for another snapshot', async () => {
  const jobs = syntheticBridgeQueue();
  const order: string[] = [];
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  jobs.enqueue(async () => { await pending; order.push('initial'); });
  const drained = jobs.drain().then(() => { order.push('snapshot'); });
  await Promise.resolve();
  assert.equal(order.length, 0);
  release();
  await drained;
  jobs.enqueue(async () => { order.push('later'); });
  await jobs.close(() => {}, async () => {});
  assert.deepEqual(order, ['initial', 'snapshot', 'later']);
});
