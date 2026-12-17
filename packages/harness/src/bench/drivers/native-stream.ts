import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { Usage } from "../../scheduler/types.js";
import {
  addUsage,
  AUTH_OR_UNAVAILABLE_RE,
  extractTextFromContent,
  hasAnyEnvKey,
  hasNonEmptyFile,
  isPlainObject,
  isWaitingUserProtocolEvent,
  parseFlexibleUsage,
  parseJsonObject,
  probeBinaryVersion,
  resolveHomeDir,
  terminateChildProcessGracefully,
} from "./shared.js";
import type {
  DriverDeliveryAck,
  DriverTurnContext,
  DriverTurnHandle,
  DriverTurnOutcome,
  RealBenchEngineId,
  RealEngineCapabilities,
  RealEngineDriver,
} from "./types.js";

export type NativeStreamDriverSpec = {
  id: RealBenchEngineId;
  defaultBin: string;
  binEnvKeys: readonly string[];
  supportsResume: boolean;
  supportsModelSelection: boolean;
  buildArgs: (ctx: DriverTurnContext) => string[];
  probeReadiness: (bin: string, env: NodeJS.ProcessEnv) => boolean;
  extractSessionId?: (rec: Record<string, unknown>) => string | null;
  parseRecord: (
    rec: Record<string, unknown>,
    state: {
      assistantText: string;
      streamedChunk: string;
      usage: Usage | null;
      errorDetail: string | null;
      model?: string;
      hasError: boolean;
    },
  ) => void;
};

function defaultSessionIdFromRecord(rec: Record<string, unknown>): string | null {
  for (const key of ["session_id", "sessionId", "chat_id", "chatId", "thread_id", "threadId"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

export function createNativeStreamBenchDriver(spec: NativeStreamDriverSpec): RealEngineDriver {
  const capabilities: RealEngineCapabilities = {
    transport: "native-cli",
    supportsResume: spec.supportsResume,
    supportsIsolatedHome: false,
    supportsNativeUsageAudit: false,
    supportsModelSelection: spec.supportsModelSelection,
  };

  return {
    id: spec.id,
    defaultBin: spec.defaultBin,
    binEnvKeys: spec.binEnvKeys,
    capabilities,

    probeVersion(bin: string, env: NodeJS.ProcessEnv): string | null {
      return probeBinaryVersion(bin, env);
    },

    probeReadiness(bin: string, env: NodeJS.ProcessEnv): boolean {
      return spec.probeReadiness(bin, env);
    },

    executeTurn(ctx: DriverTurnContext): DriverTurnHandle {
      const args = spec.buildArgs(ctx);
      const detached = process.platform !== "win32";
      let child: ChildProcess;
      try {
        child = spawn(ctx.bin, args, { cwd: ctx.workspaceDir, env: ctx.env, stdio: ["ignore", "pipe", "pipe"], detached });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          delivered: Promise.resolve({ status: "target_unavailable", detail }),
          done: Promise.resolve({
            code: null,
            signal: null,
            timedOut: false,
            assistantText: "",
            hasReply: false,
            usage: null,
            sessionId: null,
            stderr: "",
            waitingUser: false,
            errorDetail: detail,
          }),
          abort: () => {},
        };
      }

      const fallbackSid = `${spec.id}-${ctx.dispatchId}`;
      const state: {
        assistantText: string;
        streamedChunk: string;
        usage: Usage | null;
        errorDetail: string | null;
        model?: string;
        hasError: boolean;
      } = {
        assistantText: "",
        streamedChunk: "",
        usage: null,
        errorDetail: null,
        hasError: false,
      };

      let stderr = "";
      let waitingUser = false;
      let observedValidEvent = false;
      let registeredSid: string | null = spec.supportsResume ? ctx.sessionId : null;
      let resolvedDelivery = false;
      let resolveDelivery!: (ack: DriverDeliveryAck) => void;
      const delivered = new Promise<DriverDeliveryAck>(resolve => { resolveDelivery = resolve; });

      const settleDelivery = (ack: DriverDeliveryAck) => {
        if (resolvedDelivery) return;
        resolvedDelivery = true;
        clearTimeout(deliveryTimer);
        resolveDelivery(ack);
      };

      const ackSession = (sid: string, strictResumeMatch: boolean) => {
        if (strictResumeMatch && spec.supportsResume && ctx.action !== "open_new" && ctx.sessionId && sid !== ctx.sessionId) {
          const detail = `resume returned session ${sid} instead of ${ctx.sessionId}`;
          state.hasError = true;
          state.errorDetail = detail;
          terminateChildProcessGracefully(child, detached);
          settleDelivery({ status: "delivery_uncertain", detail });
          return;
        }
        if (sid !== registeredSid) {
          registeredSid = sid;
          ctx.onSessionObserved?.(sid);
        }
        if (!resolvedDelivery) {
          settleDelivery({ status: "delivered", sessionId: sid });
        }
      };

      const deliveryTimer = setTimeout(() => {
        terminateChildProcessGracefully(child, detached);
        settleDelivery({ status: "delivery_uncertain", detail: `no native session ack within ${ctx.deliveryTimeoutMs}ms` });
      }, ctx.deliveryTimeoutMs);

      let execTimedOut = false;
      const execTimer = setTimeout(() => {
        execTimedOut = true;
        terminateChildProcessGracefully(child, detached);
      }, ctx.executionTimeoutMs);

      let lineBuf = "";
      const handleCompleteLine = (line: string) => {
        const rec = parseJsonObject(line);
        if (!rec) return;
        if (isWaitingUserProtocolEvent(rec)) waitingUser = true;
        spec.parseRecord(rec, state);
        if (!state.hasError && rec.type !== "error") observedValidEvent = true;

        const explicitSid = (spec.extractSessionId ?? defaultSessionIdFromRecord)(rec);
        if (explicitSid) {
          ackSession(explicitSid, true);
        } else if (!spec.supportsResume && !resolvedDelivery && !state.hasError && rec.type !== "error") {
          // Only non-resumable stream drivers (e.g. grok) fall back eagerly on the first valid JSON line.
          // Resumable drivers (e.g. cursor) wait for an explicit session_id so resume mismatch checks stay intact.
          ackSession(fallbackSid, false);
        }
      };

      const done = new Promise<DriverTurnOutcome>(resolve => {
        let settled = false;
        const finish = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(execTimer);
          if (lineBuf) { handleCompleteLine(lineBuf); lineBuf = ""; }

          const detail = spawnErr ?? state.errorDetail ?? (stderr.trim().split(/\r?\n/).slice(-2).join(" ") || null);
          if (!resolvedDelivery) {
            if (!spawnErr && !execTimedOut && !state.hasError && code === 0 && observedValidEvent) {
              const closeFallback = spec.supportsResume && ctx.action !== "open_new" && ctx.sessionId
                ? ctx.sessionId
                : fallbackSid;
              ackSession(closeFallback, false);
            } else {
              const unavailable = Boolean(spawnErr || (detail && AUTH_OR_UNAVAILABLE_RE.test(detail)));
              settleDelivery(
                unavailable
                  ? { status: "target_unavailable", detail: detail ?? "engine unavailable" }
                  : { status: "delivery_uncertain", detail: detail ?? `exited (${code ?? signal ?? "unknown"}) before session ack` },
              );
            }
          }

          const finalText = state.assistantText.trim() || state.streamedChunk.trim();
          const effectiveCode = state.hasError && code === 0 ? 1 : code;
          resolve({
            code: effectiveCode,
            signal,
            timedOut: execTimedOut,
            assistantText: finalText,
            hasReply: !state.hasError && finalText.length > 0,
            usage: state.usage,
            sessionId: registeredSid,
            ...(state.model ? { model: state.model } : {}),
            stderr,
            waitingUser,
            errorDetail: detail,
          });
        };

        child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
          lineBuf += chunk;
          const lines = lineBuf.split("\n");
          lineBuf = lines.pop() ?? "";
          for (const line of lines) handleCompleteLine(line);
        });
        child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-8_000);
        });
        child.on("error", err => finish(null, null, err.message));
        child.on("close", (code, signal) => finish(code, signal));
      });

      return {
        delivered,
        done,
        abort: () => {
          terminateChildProcessGracefully(child, detached);
        },
      };
    },
  };
}

export const cursorDriver: RealEngineDriver = createNativeStreamBenchDriver({
  id: "cursor",
  defaultBin: "cursor-agent",
  binEnvKeys: ["HARNESS_CURSOR_BIN", "NEXTING_CURSOR_AGENT_BIN"],
  supportsResume: true,
  supportsModelSelection: true,

  buildArgs(ctx) {
    return [
      "-p",
      "--output-format", "stream-json",
      "--trust",
      "--workspace", ctx.workspaceDir,
      ...(ctx.model ? ["--model", ctx.model] : []),
      ...(ctx.action !== "open_new" && ctx.sessionId ? ["--resume", ctx.sessionId] : []),
      ctx.decoratedPrompt,
    ];
  },

  probeReadiness(bin, env) {
    if (!probeBinaryVersion(bin, env)) return false;
    if (hasAnyEnvKey(env, ["CURSOR_API_KEY"])) return true;
    try {
      const out = execFileSync(bin, ["status"], {
        env,
        encoding: "utf8",
        timeout: 8_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return /logged in/i.test(out);
    } catch {
      return false;
    }
  },

  parseRecord(rec, state) {
    if (rec.type === "assistant") {
      const msg = isPlainObject(rec.message) ? rec.message : null;
      const text = msg ? extractTextFromContent(msg.content) : typeof rec.text === "string" ? rec.text : "";
      if (text.trim()) state.assistantText = text;
      if (typeof msg?.model === "string" && msg.model.trim()) state.model = msg.model.trim();
      return;
    }
    if (rec.type === "result") {
      const u = parseFlexibleUsage(rec.usage);
      if (u) state.usage = addUsage(state.usage, u);
      if (rec.is_error === true) {
        state.hasError = true;
        state.errorDetail = typeof rec.result === "string" && rec.result.trim()
          ? rec.result.trim()
          : typeof rec.error === "string" && rec.error.trim()
            ? rec.error.trim()
            : "cursor execution failed";
      } else if (typeof rec.result === "string" && rec.result.trim()) {
        state.assistantText = rec.result;
      }
      return;
    }
    if (rec.type === "error") {
      state.hasError = true;
      const msg = typeof rec.message === "string"
        ? rec.message
        : isPlainObject(rec.error) && typeof rec.error.message === "string"
          ? rec.error.message
          : null;
      if (msg) state.errorDetail = msg;
    }
  },
});

export const grokDriver: RealEngineDriver = createNativeStreamBenchDriver({
  id: "grok",
  defaultBin: "grok",
  binEnvKeys: ["HARNESS_GROK_BIN", "NEXTING_GROK_BIN"],
  supportsResume: false,
  supportsModelSelection: true,

  buildArgs(ctx) {
    return [
      "-p", ctx.decoratedPrompt,
      "--output-format", "streaming-json",
      "--no-leader",
      "--no-memory",
      "--cwd", ctx.workspaceDir,
      ...(ctx.model ? ["-m", ctx.model] : []),
    ];
  },

  probeReadiness(bin, env) {
    if (!probeBinaryVersion(bin, env)) return false;
    if (hasAnyEnvKey(env, ["XAI_API_KEY", "GROK_API_KEY"])) return true;
    const grokHome = env.GROK_HOME?.trim() || path.join(resolveHomeDir(env), ".grok");
    return ["auth.json", "credentials.json", "config.json"].some(name => hasNonEmptyFile(path.join(grokHome, name)));
  },

  parseRecord(rec, state) {
    if (rec.type === "text") {
      const delta = typeof rec.data === "string" ? rec.data : typeof rec.text === "string" ? rec.text : "";
      if (delta) {
        state.streamedChunk += delta;
        state.assistantText = state.streamedChunk;
      }
      return;
    }
    if (rec.type === "assistant") {
      const msg = isPlainObject(rec.message) ? rec.message : null;
      const text = msg ? extractTextFromContent(msg.content) : typeof rec.text === "string" ? rec.text : "";
      if (text.trim()) state.assistantText = text;
      if (typeof msg?.model === "string" && msg.model.trim()) state.model = msg.model.trim();
      return;
    }
    if (rec.type === "end" || rec.type === "result") {
      const u = parseFlexibleUsage(rec.usage);
      if (u) state.usage = addUsage(state.usage, u);
      if (rec.stopReason === "error" || rec.stopReason === "cancelled" || rec.is_error === true) {
        state.hasError = true;
        state.errorDetail = typeof rec.error === "string" && rec.error.trim()
          ? rec.error.trim()
          : typeof rec.message === "string" && rec.message.trim()
            ? rec.message.trim()
            : typeof rec.result === "string" && rec.result.trim()
              ? rec.result.trim()
              : String(rec.stopReason ?? "grok execution failed");
      } else {
        const text = typeof rec.result === "string" && rec.result.trim()
          ? rec.result
          : typeof rec.text === "string" && rec.text.trim()
            ? rec.text
            : "";
        if (text) state.assistantText = text;
      }
      return;
    }
    if (rec.type === "error") {
      state.hasError = true;
      const msg = typeof rec.message === "string"
        ? rec.message
        : typeof rec.data === "string"
          ? rec.data
          : isPlainObject(rec.error) && typeof rec.error.message === "string"
            ? rec.error.message
            : null;
      if (msg) state.errorDetail = msg;
    }
  },
});
