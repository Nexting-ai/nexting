/** Phone Codex watch: live Desktop IPC must not wait for jsonl baseline.
 * A 90–300MB rollout index can exceed the 10s HTTP catch-up; followThread
 * is the path that carries activity_status / 正在运行. */
export async function attachCodexPhoneWatch(opts: {
  sessionId: string;
  watchJsonl: (sessionId: string) => Promise<void>;
  followThread?: (sessionId: string) => Promise<void>;
}): Promise<void> {
  const jsonl = opts.watchJsonl(opts.sessionId);
  if (!opts.followThread) {
    await jsonl;
    return;
  }
  void jsonl.catch(() => undefined);
  await opts.followThread(opts.sessionId);
}
