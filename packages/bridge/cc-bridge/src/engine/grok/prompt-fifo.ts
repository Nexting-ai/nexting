/** Per-session FIFO around `session/prompt`. Concurrent phone sends stack. */
export function createGrokPromptFifo() {
  const tails = new Map<string, Promise<unknown>>();
  return function enqueue<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = tails.get(sessionId) ?? Promise.resolve();
    const pending = previous.then(operation, operation);
    tails.set(
      sessionId,
      pending.then(
        () => undefined,
        () => undefined,
      ),
    );
    return pending;
  };
}
