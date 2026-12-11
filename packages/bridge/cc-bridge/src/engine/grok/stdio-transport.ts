import type { ChildProcess } from "node:child_process";
import { spawnEngine } from "../../engine-spawn.js";
import { createCodexJsonlReader } from "../codex-jsonl-reader.js";
import type { AcpTransport } from "./acp-client.js";
import { grokSelfhostProfile } from "./selfhost-policy.js";

export type GrokStdioHandle = AcpTransport & {
  child: ChildProcess;
  stop: () => void;
};

export function startGrokStdioTransport(opts: {
  bin: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}): GrokStdioHandle {
  // A self-hosted bridge owns its agent; it never connects to the shared leader.
  if ((grokSelfhostProfile() || grokSelfhostProfile(opts.env)) && !opts.args.includes("--no-leader")) {
    throw new Error("selfhost_grok_shared_leader_forbidden");
  }
  const child = spawnEngine(opts.bin, opts.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: opts.env ?? process.env,
  });
  const handlers: Array<(msg: unknown) => void> = [];
  const closeHandlers: Array<(error: Error) => void> = [];
  let failure: Error | undefined;
  const closed = (error: Error) => {
    if (failure) return;
    failure = error;
    for (const handler of closeHandlers) handler(error);
  };
  child.on("error", () => closed(new Error("Grok process failed to start")));
  child.on("close", () => closed(new Error("Grok process exited")));
  child.stdin?.on("error", () => closed(new Error("Grok input pipe closed")));
  if (!child.stdout) throw new Error("grok stdio stdout missing");
  // ACP diagnostics can fill a pipe and stop the child's RPC loop. Discard
  // without logging prompts or credentials, even if nobody consumes stderr.
  child.stderr?.resume();
  const rl = createCodexJsonlReader(child.stdout);
  rl.on("error", () => closed(new Error("Grok output pipe closed")));
  rl.on("data", (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      for (const handler of handlers) handler(parsed);
    } catch {
      /* ignore non-JSON chatter */
    }
  });
  return {
    child,
    send(msg: unknown) {
      if (failure) throw failure;
      child.stdin?.write(`${JSON.stringify(msg)}\n`);
    },
    onMessage(handler) {
      handlers.push(handler);
    },
    onClose(handler) {
      if (failure) handler(failure);
      else closeHandlers.push(handler);
    },
    stop() {
      closed(new Error("Grok transport stopped"));
      rl.destroy();
      child.kill("SIGTERM");
    },
  };
}
