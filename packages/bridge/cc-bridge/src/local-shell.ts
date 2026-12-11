// Orchestrates a local terminal "shell" over a bridge SessionRunner: terminal
// stdin lines → runner.send; runner frames → terminal render. Captures the real
// session id from system_init (for brand-new sessions) and re-keys the manager
// so the phone can attach to the same live runner. I/O (stdin/stdout) is injected
// for testability — the wiring in bridge.ts passes the real process streams.
import type { AttachManager } from "./attach-manager.js";
import type { TranslatedFrame } from "./stream-translate.js";
import { renderFrame } from "./terminal-render.js";

export type LocalShellOptions = {
  attachMgr: AttachManager;
  sessionId: string; // "new" for a fresh session, or an existing id to resume
  cwd: string;
  write: (s: string) => void; // injected stdout writer (process.stdout.write)
};

export type LocalShell = {
  onLine: (line: string) => void;
  currentSessionId: () => string;
  stop: () => void;
};

export function startLocalShell(opts: LocalShellOptions): LocalShell {
  let sid = opts.sessionId;
  const runner = opts.attachMgr.attachLocal({ sessionId: sid, cwd: opts.cwd });

  const sink = (f: TranslatedFrame) => {
    if (sid === "new" && f.type === "event" && f.kind === "system_init") {
      const real = (f.payload as Record<string, unknown>).session_id;
      if (typeof real === "string" && real) {
        opts.attachMgr.rekey("new", real);
        sid = real;
        opts.write(`\n[会话已就绪: ${real}]  手机现在可以接入这个会话。\n`);
      }
    }
    const text = renderFrame(f);
    if (text) opts.write(text);
  };
  runner.addSink(sink);

  return {
    onLine: (line) => {
      const t = line.trim();
      if (!t) return;
      runner.send(t);
    },
    currentSessionId: () => sid,
    stop: () => {
      runner.removeSink(sink);
      runner.stop();
    },
  };
}
