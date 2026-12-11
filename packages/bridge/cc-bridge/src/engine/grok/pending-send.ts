/** Queue Cloud frames while the grok-bridge socket is down. */
export function createPendingSendQueue() {
  const pending: unknown[] = [];
  return {
    enqueue(payload: unknown) {
      pending.push(payload);
    },
    flush(send: (payload: unknown) => boolean) {
      while (pending.length > 0) {
        if (!send(pending[0])) return;
        pending.shift();
      }
    },
  };
}
