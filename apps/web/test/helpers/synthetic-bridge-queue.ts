import assert from 'node:assert/strict';

/** Serialise synthetic bridge replies. Stop admitting work before releasing a
 * held command, then give every accepted reply a chance to use its socket. */
export function syntheticBridgeQueue() {
  const failures: string[] = [];
  let closing = false;
  let tail = Promise.resolve();
  return {
    failures,
    enqueue(reply: () => Promise<void>) {
      if (closing) return;
      tail = tail.then(reply).catch(error => {
        failures.push(error instanceof Error ? error.message : 'synthetic_bridge_failure');
      });
    },
    /** Wait for the replies already accepted, leaving the queue open. */
    drain: () => tail,
    async close(releaseWaits: () => void, dispose: () => Promise<void>) {
      closing = true;
      try {
        releaseWaits();
        await tail;
      } finally {
        await dispose();
      }
      assert.deepEqual(failures, [], 'Synthetic bridge failures');
    },
  };
}
