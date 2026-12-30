import assert from 'node:assert/strict';
import test from 'node:test';
import { DecisionQueue } from '../src/queue.js';

test('adjacent PTY reads share a parser job without crossing a command or session', async () => {
 const queue = new DecisionQueue();
 const first = {};
 const second = {};
 const steps: string[] = [];
 let release!: () => void;
 void queue.run(() => new Promise<void>(resolve => { release = resolve; }));

 const read = (owner: object, value: string) => {
  queue.runOutput(owner, Buffer.from(value), async bytes => {
   steps.push(Buffer.from(bytes).toString());
  });
 };
 read(first, '1');
 read(first, '2');
 void queue.run(() => { steps.push('command'); });
 read(first, '3');
 read(second, '4');
 read(first, '5');
 void queue.run(() => { steps.push('safety'); }, true);
 read(first, '6');
 const drained = queue.run(() => {});
 release();
 await drained;
 assert.deepEqual(steps, ['safety', '12', 'command', '3', '4', '5', '6']);
});
