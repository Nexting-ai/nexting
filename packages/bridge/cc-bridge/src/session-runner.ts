import type { CodexGoalAction, CodexGoalIntent, CodexGoalResult } from "./engine/codex-thread-goal.js";
import { isNetworkExecutionCurrent } from "./network-execution-fence.js";
// Owns one persistent engine child for an attached session.
// Spawns it, parses stdout NDJSON line-by-line through the adapter's translate(),
// and exposes send / answer / deny / stop. spawn is injected for testability.

import * as fs from "node:fs";
import * as os from "node:os";
import { StringDecoder } from "node:string_decoder";
import type { TranslatedFrame } from "./stream-translate.js";
import { canWriteStdio, queuedWriteOutcome, writeQueuedLine, type AdapterIO, type EngineAdapter, type EngineReadyState } from "./engine/adapter.js";
import { createClaudeAdapter } from "./engine/claude-adapter.js";
import {
  writeMcpConfig,
  cleanupMcpConfig,
  releaseMcpRelay,
  type McpConfigInput,
} from "./mcp-config.js";

export type ChildLike = {
  pid?: number;
  /** Set by spawns that start a fresh runtime instead of attaching a warm one. */
  coldStart?: boolean;
  stdin: {
    write: (s: string) => void;
    writeQueued?: AdapterIO["writeQueued"];
    /** Buffered transports must check the guard at their physical write boundary. */
    canWriteGuarded?: () => boolean;
    writeGuarded?: (line: string, guard: () => boolean) => Promise<boolean>;
  };
  stdout: { on: (ev: "data", cb: (chunk: Buffer | string) => void) => void };
  stderr?: { on: (ev: "data", cb: (chunk: Buffer | string) => void) => void };
  on: (ev: string, cb: (...a: any[]) => void) => void;
  kill: (signal?: string) => void;
};

export type SpawnFn = (
  command: string,
  args: string[],
  /** `resumeSessionId` lets a desktop-aware spawn (codex) route new vs existing
   * sessions differently — new sessions must use the spawned app-server, see
   * `shouldDriveDesktop`. Undefined for a brand-new session. */
  opts: {
    cwd: string;
    resumeSessionId?: string;
    /** Stable route/lease key when a new thread has no canonical id yet. */
    routeSessionId?: string;
    /** Atomic create+first-turn can safely use Desktop's deferred create path. */
    preferDesktopForNew?: boolean;
    /** Skip the live managed-daemon socket and spawn stdio app-server. */
    preferStdio?: boolean;
    /** Provider-launch env resolved by the adapter (claude: the session's
     * inherited Kimi / CC-Switch / official routing). The spawn site merges
     * it over its own base env. */
    env?: Record<string, string>;
  },
) => ChildLike;

export type SessionRunnerOptions = {
  sessionId: string;
  cwd: string;
  /** Existing session id to resume; omit for a brand-new session. */
  resumeSessionId?: string;
  routeSessionId?: string;
  preferDesktopForNew?: boolean;
  preferStdio?: boolean;
  spawn: SpawnFn;
  onFrame: (frame: TranslatedFrame) => void;
  /** Recheck execution admission after asynchronous media preparation. */
  beforeSend?: () => void;
  validateCreateCwd?: () => boolean;
  /** Settle a refused queued send using its original request identity. */
  onSendError?: (error: unknown, requestId?: string) => void;
  onExit?: (code: number | null, signal?: string | null) => void;
  /** Child failed to spawn / errored (e.g. `claude` not on PATH → ENOENT).
   * Without handling this the Node 'error' event is uncaught and crashes the bridge. */
  onError?: (err: Error) => void;
  /** Override the engine binary. Defaults to adapter.command().bin (already an absolute resolved path). */
  command?: string;
  /** Engine adapter (claude | codex). Defaults to claude when omitted. */
  adapter?: EngineAdapter;
  /** Device-tool MCP proxy config for this session. When present, the runner
   * writes the per-session MCP config before spawn (claude: a JSON file passed
   * as `--mcp-config`; codex: merged into ~/.codex/config.toml) and removes it
   * on child exit. Omit (e.g. tests) to spawn with no device tools. */
  mcp?: McpConfigInput;
};

export type FrameSink = (frame: TranslatedFrame) => void;

export type SessionRunner = {
  send: (content: string, requestId?: string, isCurrent?: () => boolean, onHandoff?: () => void, admitWrite?: () => boolean | Promise<() => boolean>, confirmWrite?: (current: () => boolean, registerUnwritten: (rollback: () => void) => void) => boolean, correlation?: symbol) => void | Promise<"dispatched" | "skipped" | "error">;
  answer: (
    controlRequestId: string,
    updatedInput: unknown,
    responseId?: string,
  ) => void;
  deny: (
    controlRequestId: string,
    message: string,
    responseId?: string,
  ) => void;
  /** Switch the engine's model (official /model semantics). Returns true if the
   * adapter supports it (a stdin line was written / state recorded), false if
   * the engine has no model-switch path. */
  setModel: (model: string, effort?: string, serviceTier?: string) => boolean;
  editQueuedTurn: (itemId: string, content: string) => boolean;
  deleteQueuedTurn: (itemId: string) => boolean;
  closeQueue: () => boolean;
  steerQueuedTurn: (itemId: string) => boolean;
  steerLiveTurn: (content: string, requestId?: string) => boolean;
  supportsGoal: () => boolean;
  /** Re-publish known goal truth without starting or commanding a runtime. */
  reemitGoal: () => void;
  /** Null when this runner's engine cannot write the thread goal. */
  goalCommand: (
    action: CodexGoalAction,
    intent: CodexGoalIntent,
  ) => Promise<CodexGoalResult> | null;
  ready: () => Promise<EngineReadyState | null>;
  cancel: () => boolean;
  cancelExpectedTurn: (expectedTurnId: string) => boolean;
  respondRequest: (
    requestId: string,
    result: unknown,
    responseId: string,
  ) => boolean;
  stop: () => void;
  /** Add another output sink (e.g. a local terminal renderer alongside the cloud forward). */
  addSink: (sink: FrameSink) => void;
  removeSink: (sink: FrameSink) => void;
  /** Re-point the device-tool MCP proxy at the real session id once a brand-new
   * ("new") session learns it via system_init. Rewrites the SAME config file's
   * CONTENTS in place (the file path stays stable so claude's already-baked
   * `--mcp-config <path>` keeps resolving) — the proxy reads it lazily on its
   * first tool call, which is always after rekey. No-op when no mcp config. */
  rewriteMcpRoute: (realSessionId: string) => void;
};

/** Phone skill-install sends `~`. node-pty cannot spawn that literal. */
export function expandHomeCwd(cwd: string): string {
  const trimmed = (cwd ?? "").trim();
  if (!trimmed) return os.homedir();
  return trimmed.replace(/^~(?=$|[/\\])/, os.homedir());
}

/** A claude child spawned with a non-existent cwd fails with a MISLEADING
 * `spawn <command> ENOENT` (Node attributes the missing cwd to the command).
 * A session whose original directory was moved/deleted must still open, so fall
 * back to the home directory when the recorded cwd is gone or isn't a directory.
 * Phone skill-install sends `~` (not a real path) — expand it before stat/spawn. */
export function resolveSafeCwd(cwd: string): string {
  const expanded = expandHomeCwd(cwd);
  try {
    if (expanded && fs.statSync(expanded).isDirectory()) return expanded;
  } catch {
    /* missing / not a directory → fall back */
  }
  return os.homedir();
}

export function createSessionRunner(opts: SessionRunnerOptions): SessionRunner {
  const adapter = opts.adapter ?? createClaudeAdapter();
  // Write the per-session device-tool MCP config BEFORE spawn so the engine sees
  // it on startup. claude loads it via --mcp-config (path returned here); codex
  // writes ~/.codex/config.toml in place and returns null. A failed write
  // (returns null / never throws) simply means the session runs without device
  // tools — it must never block the session.
  let mcpConfigPath: string | null = null;
  if (opts.mcp) {
    mcpConfigPath = writeMcpConfig(opts.mcp);
  }
  let child: ChildLike;
  let childGeneration = 0;
  let childLive = true;
  let terminated = false;

  // Managed routes release their lease on kill or exit, independently of
  // adapter disposal. A failed spawn can emit error without ever exiting.
  function terminate() {
    if (terminated) return;
    terminated = true;
    try { dispose(); }
    finally { child?.kill(); }
  }

  // stop() need not produce an exit event. Retire timers and MCP resources
  // once, even when error and exit follow the same intentional shutdown.
  function dispose() {
    if (!childLive) return;
    childLive = false;
    if (opts.mcp) {
      cleanupMcpConfig(opts.mcp.engine, opts.mcp.sessionId, opts.mcp.home);
      releaseMcpRelay(opts.mcp);
    }
    adapter.dispose?.();
  }

  // Frames fan out to every sink (cloud forward + optional local terminal).
  const sinks = new Set<FrameSink>();
  if (opts.onFrame) sinks.add(opts.onFrame);
  const emit = (f: TranslatedFrame) => {
    // Goal truth belongs to the live execution owner. Late native goal replies
    // must not overwrite a replacement, while terminal/receipt delivery keeps
    // its existing semantics after stop.
    if (f.type === "event" && f.kind === "codex_goal" &&
        (!childLive || !isNetworkExecutionCurrent(child))) return;
    for (const s of sinks) {
      try {
        s(f);
      } catch {
        /* one bad sink must not break the rest of the fan-out */
      }
    }
  };

  const io: AdapterIO = {
    validateCreateCwd: opts.validateCreateCwd,
    write: line => child.stdin.write(line),
    writeQueued(line) {
      const original = child;
      if (!isNetworkExecutionCurrent(original) || !childLive || child !== original) return "failed_unsent";
      return queuedWriteOutcome(original.stdin, line);
    },
  };
  adapter.setEventSink?.(emit);


  function startChild(resumeSessionId?: string): void {
    const {bin, args, env} = adapter.command(resumeSessionId, {cwd: opts.cwd, mcpConfigPath: mcpConfigPath ?? undefined});
    child = opts.spawn(opts.command ?? bin, args, {
      cwd: opts.validateCreateCwd ? opts.cwd : resolveSafeCwd(opts.cwd), resumeSessionId,
      routeSessionId: opts.routeSessionId ?? opts.sessionId,
      preferDesktopForNew: resumeSessionId ? false : opts.preferDesktopForNew,
      preferStdio: opts.preferStdio, env,
    });
    if (child.coldStart) adapter.noteColdStart?.();
    const generation = ++childGeneration;
  // Decode stdout through a StringDecoder so a multi-byte UTF-8 character (e.g.
  // any CJK glyph is 3 bytes) split across two `data` events is buffered and
  // reassembled instead of each half being decoded independently into U+FFFD.
  // Plain `chunk.toString()` corrupted streamed CJK deltas mid-turn (garbled
  // text that "healed" once the final transcript was re-read from the jsonl).
  const decoder = new StringDecoder("utf8");
  let buf = "";
  child.stdout.on("data", (chunk) => {
    if (generation !== childGeneration) return;
    buf += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue; // non-JSON noise
      }
      for (const frame of adapter.translate(parsed, io)) emit(frame);
    }
  });

  // MUST handle 'error' — an unhandled spawn failure (ENOENT etc.) crashes the
  // whole bridge process. Surface it instead so the phone gets a real error.
  child.on("error", (err: Error) => {
    if (generation !== childGeneration || terminated) return;
    try { terminate(); } finally { opts.onError?.(err); }
  });
  child.on("exit", (code: number | null, signal: string | null) => {
    if (generation !== childGeneration) return;
    terminated = true;
    dispose();
    opts.onExit?.(code ?? null, signal ?? null);
  });

  // Engine handshake (claude: noop; codex: initialize + thread setup). Listener is already attached above so handshake responses are not missed.
  adapter.start(io, resumeSessionId);

  }
  try { startChild(opts.resumeSessionId); }
  catch (error) { terminate(); throw error; }

  // Sends run through a serial chain so an image prefetch (codex downloads
  // trusted media URLs into its data-URL cache before the turn is encoded —
  // its app-server rejects remote image URLs) cannot reorder a later
  // plain-text send ahead of an earlier photo send. prefetchTurnMedia never
  // rejects, but .catch keeps the chain unbreakable regardless.
  let sendChain: Promise<void> = Promise.resolve();

  return {
    send: (content, requestId, isCurrent = () => true, onHandoff, admitWrite, confirmWrite, correlation) => {
      let handedOff = false;
      const run = sendChain.then(async () => {
        const original = child;
        const writable = () => !!original.stdin.writeGuarded || canWriteStdio(original.stdin);
        if (!isCurrent() || !isNetworkExecutionCurrent(child)) return "skipped" as const;
        opts.beforeSend?.();
        await adapter.prefetchTurnMedia?.(content);
        if (confirmWrite && !opts.resumeSessionId && adapter.waitForCreatedThread &&
            !await adapter.waitForCreatedThread()) {
          if (childLive) emit({ type: "event", kind: "send_receipt",
            payload: { requestId, ok: false, error: "session_not_ready_timeout", safeToRetry: true } });
          return "skipped" as const;
        }
        if (!isCurrent() || !isNetworkExecutionCurrent(child)) return "skipped" as const;
        opts.beforeSend?.();
        if (admitWrite) {
          const ready = () => {
            if (adapter.canWriteNow?.(content) !== false) return true;
            emit({ type: "event", kind: "send_receipt",
              payload: { requestId, ok: false, error: "session_busy", safeToRetry: true } });
            return false;
          };
          if (!childLive || !ready() || !writable()) return "skipped" as const;
          if (correlation && original.stdin.canWriteGuarded?.() === false) return "skipped" as const;
          const admitted = admitWrite();
          if (typeof admitted === "boolean") {
            if (!admitted) return "skipped" as const;
          } else {
            const commit = await admitted;
            if (!childLive || !isCurrent() || !isNetworkExecutionCurrent(child)) return "skipped" as const;
            opts.beforeSend?.();
            if (!ready() || !writable() || !commit()) return "skipped" as const;
          }
        }
        const current = () => childLive && child === original && isCurrent() && isNetworkExecutionCurrent(original);
        if (admitWrite && (!current() || !writable())) return "skipped" as const;
        // Ordinary Codex turns can synchronously emit a receipt during encoding.
        // Controlled turns register only inside the final write guard below.
        if (!admitWrite) {
          handedOff = true;
          onHandoff?.();
        }
        const line = adapter.encodeUserTurn(content, requestId, !!admitWrite, correlation);
        if (admitWrite) {
          let rollback: (() => void) | undefined;
          let sent = false;
          const ready = () => current() && adapter.canWriteNow?.(content, requestId) !== false && writable();
          const guard = () => {
            if (handedOff || !ready() || (confirmWrite && !confirmWrite(ready, undo => { rollback = undo; })))
              return false;
            // A controlled confirmation has already run ready() inside its
            // final check. Re-entering the host now could veto a settled send.
            const committed = !!correlation && !!confirmWrite;
            if (!writable() || (!committed && !ready())) return false;
            handedOff = true;
            onHandoff?.();
            return committed || current();
          };
          try {
            if (!line) return "skipped" as const;
            if (original.stdin.writeGuarded) sent = await original.stdin.writeGuarded(line, guard);
            else if (guard() && writable()) {
              original.stdin.write(line);
              sent = true;
            }
            if (!sent) return "skipped" as const;
          } finally {
            if (!sent) {
              handedOff = false;
              adapter.discardUnwrittenTurn?.(requestId);
              rollback?.();
            }
          }
        } else if (line) child.stdin.write(line);
        return "dispatched" as const;
      });
      sendChain = run.then(() => undefined, () => undefined);
      return run.catch((error) => { opts.onSendError?.(error, requestId); return handedOff ? ("error" as const) : ("skipped" as const); });
    },
    answer: (id, updatedInput, responseId) => {
      // Message-question answers can start a new turn after their source ends.
      // Apply the same account/network admission before any journal or wire write.
      if (id.startsWith("codex-async:")) {
        try {
          if (!isNetworkExecutionCurrent(child)) throw new Error("Execution network changed");
          opts.beforeSend?.();
        } catch {
          emit({ type: "event", kind: "control_receipt", payload: {
            controlRequestId: id, ...(responseId ? { responseId } : {}), ok: false, status: "rejected",
          } });
          return;
        }
      }
      const line = adapter.encodeAnswer(id, updatedInput, responseId);
      if (!line) {
        if (adapter.controlResponseAck === "stdin_write" && !adapter.expectsControlReceipt?.(id)) {
          emit({
            type: "event",
            kind: "control_receipt",
            payload: {
              controlRequestId: id,
              ...(responseId ? { responseId } : {}),
              ok: false,
              status: "rejected",
            },
          });
        }
        return;
      }
      try {
        child.stdin.write(line);
        if (adapter.controlResponseAck === "stdin_write" && !adapter.expectsControlReceipt?.(id)) {
          emit({
            type: "event",
            kind: "control_receipt",
            payload: {
              controlRequestId: id,
              ...(responseId ? { responseId } : {}),
              ok: true,
              status: "accepted",
            },
          });
        }
      } catch (error) {
        adapter.controlResponseWriteFailed?.(id, responseId);
        if (adapter.controlResponseAck === "stdin_write" && !adapter.expectsControlReceipt?.(id)) {
          emit({
            type: "event",
            kind: "control_receipt",
            payload: {
              controlRequestId: id,
              ...(responseId ? { responseId } : {}),
              ok: false,
              status: "rejected",
              error:
                error instanceof Error ? error.message : "stdin write failed",
            },
          });
        }
      }
    },
    deny: (id, message, responseId) => {
      const line = adapter.encodeDeny(id, message, responseId);
      if (!line) {
        if (adapter.controlResponseAck === "stdin_write" && !adapter.expectsControlReceipt?.(id)) {
          emit({
            type: "event",
            kind: "control_receipt",
            payload: {
              controlRequestId: id,
              ...(responseId ? { responseId } : {}),
              ok: false,
              status: "rejected",
            },
          });
        }
        return;
      }
      try {
        child.stdin.write(line);
        if (adapter.controlResponseAck === "stdin_write" && !adapter.expectsControlReceipt?.(id)) {
          emit({
            type: "event",
            kind: "control_receipt",
            payload: {
              controlRequestId: id,
              ...(responseId ? { responseId } : {}),
              ok: true,
              status: "accepted",
            },
          });
        }
      } catch (error) {
        adapter.controlResponseWriteFailed?.(id, responseId);
        if (adapter.controlResponseAck === "stdin_write" && !adapter.expectsControlReceipt?.(id)) {
          emit({
            type: "event",
            kind: "control_receipt",
            payload: {
              controlRequestId: id,
              ...(responseId ? { responseId } : {}),
              ok: false,
              status: "rejected",
              error:
                error instanceof Error ? error.message : "stdin write failed",
            },
          });
        }
      }
    },
    setModel: (model, effort, serviceTier) => {
      const line = adapter.encodeSetModel?.(model, effort, serviceTier);
      if (line == null) return false;
      // Codex returns a noop wire line (state stashed for the next turn/start);
      // Claude returns a real set_model control_request. Both are valid stdin.
      if (line) child.stdin.write(line);
      return true;
    },
    editQueuedTurn: (itemId, content) =>
      adapter.editQueuedTurn?.(itemId, content) ?? false,
    deleteQueuedTurn: (itemId) => adapter.deleteQueuedTurn?.(itemId) ?? false,
    closeQueue: () => adapter.closeQueue?.() ?? false,
    supportsGoal: () => typeof adapter.goalCommand === "function",
    reemitGoal: () => {
      if (!childLive || !isNetworkExecutionCurrent(child)) return;
      for (const frame of adapter.replayGoal?.() ?? []) emit(frame);
    },
    goalCommand: (action, intent) => {
      const command = adapter.goalCommand?.(action, intent);
      if (!command) return null;
      if ("result" in command) return Promise.resolve(command.result);
      child.stdin.write(command.line);
      return command.pending;
    },
    steerQueuedTurn: (itemId) => {
      const original = child;
      if (!childLive || !isNetworkExecutionCurrent(original)) return false;
      const line = adapter.steerQueuedTurn?.(itemId) ?? "";
      if (!line) return false;
      if (!childLive || original !== child || !isNetworkExecutionCurrent(original)) {
        adapter.queuedTurnWriteResult?.(line, "failed_unsent");
        return false;
      }
      return writeQueuedLine(line, io, adapter.queuedTurnWriteResult);
    },
    steerLiveTurn: (content, requestId) => {
      const line = adapter.steerLiveTurn?.(content, requestId) ?? "";
      if (!line) return false;
      child.stdin.write(line);
      return true;
    },
    ready: () => adapter.ready?.() ?? Promise.resolve(null),
    cancelExpectedTurn: (expectedTurnId) => adapter.cancelExpectedTurn?.(expectedTurnId) ?? false,
    cancel: () => {
      if (adapter.cancel) {
        adapter.cancel();
        return true;
      }
      try {
        child.kill("SIGINT");
        return true;
      } catch {
        return false;
      }
    },
    respondRequest: (requestId, result, responseId) =>
      adapter.respondRequest?.(requestId, result, responseId) ?? false,
    stop: terminate,
    addSink: (s) => sinks.add(s),
    removeSink: (s) => sinks.delete(s),
    rewriteMcpRoute: (realSessionId) => {
      if (!opts.mcp || opts.mcp.routeSessionId === realSessionId) return;
      // Keep the file/block KEY (opts.mcp.sessionId) stable; only change the
      // routed session id so the path baked into argv still resolves.
      opts.mcp = { ...opts.mcp, routeSessionId: realSessionId };
      writeMcpConfig(opts.mcp);
    },
  };
}
