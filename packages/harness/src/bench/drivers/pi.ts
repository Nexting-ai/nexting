import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Usage } from "../../scheduler/types.js";
import {
  AUTH_OR_UNAVAILABLE_RE,
  extractTextFromContent,
  hasAnyEnvKey,
  hasNonEmptyJsonFile,
  isPlainObject,
  isWaitingUserProtocolEvent,
  parseFlexibleUsage,
  parseJsonObject,
  probeBinaryVersion,
  rawUsageTotal,
  resolveHomeDir,
  safeCleanupDir,
  terminateChildProcessGracefully,
  verifyDispatchMarkerInFiles,
  ZERO_USAGE,
} from "./shared.js";
import type {
  DriverDeliveryAck,
  DriverIsolatedEnv,
  DriverIsolationContext,
  DriverTurnContext,
  DriverTurnHandle,
  DriverTurnOutcome,
  RealEngineCapabilities,
  RealEngineDriver,
} from "./types.js";

const PI_CAPABILITIES: RealEngineCapabilities = {
  transport: "native-cli",
  supportsResume: true,
  supportsIsolatedHome: true,
  supportsNativeUsageAudit: true,
  supportsModelSelection: true,
};

const PI_PROVIDER_API_KEYS = [
  "XAI_API_KEY",
  "GEMINI_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
] as const;

export function resolvePiAgentDir(env: NodeJS.ProcessEnv): string {
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  return path.join(resolveHomeDir(env), ".pi", "agent");
}

function readSafeMinimalPiSettings(sourceDir: string, sessionsDir: string): Record<string, unknown> {
  const minimal: Record<string, unknown> = {
    sessionDir: sessionsDir,
    quietStartup: true,
  };
  const srcSettings = path.join(sourceDir, "settings.json");
  try {
    if (fs.existsSync(srcSettings) && fs.statSync(srcSettings).size <= 256 * 1024) {
      const parsed: unknown = JSON.parse(fs.readFileSync(srcSettings, "utf8"));
      if (isPlainObject(parsed)) {
        if (typeof parsed.defaultProvider === "string" && parsed.defaultProvider.trim()) {
          minimal.defaultProvider = parsed.defaultProvider.trim();
        }
        if (typeof parsed.defaultModel === "string" && parsed.defaultModel.trim()) {
          minimal.defaultModel = parsed.defaultModel.trim();
        }
      }
    }
  } catch { /* ignore malformed host settings */ }
  return minimal;
}

export function prepareIsolatedPiAgentDir(sourceDir: string, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexting-${prefix}-`));
  fs.chmodSync(dir, 0o700);
  const sessionsDir = path.join(dir, "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });

  // Copy ONLY auth.json (+ optional models.json) and write minimal settings.json with zero mcp.json.
  for (const name of ["auth.json", "models.json"]) {
    const src = path.join(sourceDir, name);
    if (fs.existsSync(src)) {
      const dst = path.join(dir, name);
      fs.copyFileSync(src, dst);
      try { fs.chmodSync(dst, 0o600); } catch { /* ignore */ }
    }
  }
  const settingsPath = path.join(dir, "settings.json");
  fs.writeFileSync(settingsPath, `${JSON.stringify(readSafeMinimalPiSettings(sourceDir, sessionsDir), null, 2)}\n`, { mode: 0o600 });
  return dir;
}

function formatPiModel(msg: Record<string, unknown>): string | undefined {
  const model = typeof msg.model === "string" && msg.model.trim() ? msg.model.trim() : "";
  if (!model) return undefined;
  const provider = typeof msg.provider === "string" && msg.provider.trim() ? msg.provider.trim() : "";
  return provider && !model.includes("/") ? `${provider}/${model}` : model;
}

function mergeMaxUsage(prior: Usage, incoming: Usage): Usage {
  return {
    input: Math.max(prior.input, incoming.input),
    cacheRead: Math.max(prior.cacheRead, incoming.cacheRead),
    cacheWrite: Math.max(prior.cacheWrite, incoming.cacheWrite),
    output: Math.max(prior.output, incoming.output),
  };
}

export function parsePiSessionFileUsage(text: string): {
  sessionId: string | null;
  usage: Usage | null;
  model?: string;
  contextTokens?: number;
} {
  let sessionId: string | null = null;
  let observedModel: string | undefined;
  let lastContextTokens: number | undefined;
  const receipts = new Map<string, Usage>();
  let lineIndex = 0;

  for (const line of text.split(/\r?\n/)) {
    lineIndex += 1;
    const rec = parseJsonObject(line);
    if (!rec) continue;
    if (rec.type === "session" && typeof rec.id === "string" && rec.id.trim()) {
      sessionId ??= rec.id.trim();
      continue;
    }
    const msg = isPlainObject(rec.message) ? rec.message : null;
    const isAssistant = rec.type === "message" && msg?.role === "assistant";
    const isExtra = rec.type === "usage" || rec.type === "compaction" || rec.type === "branch_summary";
    const isToolUsage = rec.type === "message" && msg?.role === "toolResult" && msg.usage != null;
    if (!isAssistant && !isExtra && !isToolUsage) continue;

    if (isAssistant && msg) {
      const m = formatPiModel(msg);
      if (m) observedModel = m;
    }
    const parsed = parseFlexibleUsage(isExtra ? rec.usage : msg?.usage);
    if (!parsed) continue;
    if (isAssistant && rawUsageTotal(parsed) > 0) {
      lastContextTokens = parsed.input + parsed.cacheRead + parsed.cacheWrite;
    }
    const responseId = isAssistant && typeof msg?.responseId === "string" && msg.responseId.trim()
      ? `response:${msg.provider ?? ""}:${msg.responseId.trim()}`
      : typeof rec.id === "string" && rec.id.trim()
        ? `entry:${rec.id.trim()}`
        : `line:${lineIndex}`;
    const prior = receipts.get(responseId);
    receipts.set(responseId, prior ? mergeMaxUsage(prior, parsed) : parsed);
  }

  if (receipts.size === 0) {
    return {
      sessionId,
      usage: null,
      ...(observedModel ? { model: observedModel } : {}),
      ...(lastContextTokens !== undefined && lastContextTokens > 0 ? { contextTokens: lastContextTokens } : {}),
    };
  }
  const total: Usage = { ...ZERO_USAGE };
  for (const r of receipts.values()) {
    total.input += r.input;
    total.cacheRead += r.cacheRead;
    total.cacheWrite += r.cacheWrite;
    total.output += r.output;
  }
  return {
    sessionId,
    usage: total,
    ...(observedModel ? { model: observedModel } : {}),
    ...(lastContextTokens !== undefined && lastContextTokens > 0 ? { contextTokens: lastContextTokens } : {}),
  };
}

export function sanitizePiSessionIdForFile(raw: string): string {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[/\\]/g, "_")
    .replace(/\.\.+/g, "_")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^[._-]+/, "")
    .slice(0, 96);
  return cleaned || `pi-${randomUUID().slice(0, 12)}`;
}

function buildPiArgs(ctx: DriverTurnContext, sessionFile: string): string[] {
  return [
    "--mode", "json",
    "--session", sessionFile,
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-context-files",
    ...(ctx.model ? ["--model", ctx.model] : []),
    "-p", ctx.decoratedPrompt,
  ];
}

export const piDriver: RealEngineDriver = {
  id: "pi",
  defaultBin: "pi",
  binEnvKeys: ["HARNESS_PI_BIN", "NEXTING_PI_BIN"],
  capabilities: PI_CAPABILITIES,

  probeVersion(bin: string, env: NodeJS.ProcessEnv): string | null {
    return probeBinaryVersion(bin, env);
  },

  probeReadiness(bin: string, env: NodeJS.ProcessEnv): boolean {
    if (!probeBinaryVersion(bin, env)) return false;
    if (hasAnyEnvKey(env, PI_PROVIDER_API_KEYS)) return true;
    const authPath = path.join(resolvePiAgentDir(env), "auth.json");
    return hasNonEmptyJsonFile(authPath);
  },

  prepareIsolatedEnv(ctx: DriverIsolationContext): DriverIsolatedEnv {
    const safeId = ctx.taskId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
    const prefix = ctx.mode === "fresh" ? `pi-fresh-${safeId}` : "pi-next";
    const dir = prepareIsolatedPiAgentDir(ctx.sourceDir, prefix);
    const sessionsDir = path.join(dir, "sessions");
    return {
      dir,
      env: {
        ...ctx.env,
        PI_CODING_AGENT_DIR: dir,
        PI_CODING_AGENT_SESSION_DIR: sessionsDir,
      },
      cleanup: () => safeCleanupDir(dir),
    };
  },

  async readBaselineUsage({ sessionFile }) {
    if (!sessionFile || !fs.existsSync(sessionFile)) return null;
    try {
      const text = await readFile(sessionFile, "utf8");
      return parsePiSessionFileUsage(text).usage;
    } catch {
      return null;
    }
  },

  executeTurn(ctx: DriverTurnContext): DriverTurnHandle {
    const preSessionId = ctx.action !== "open_new" && ctx.sessionId
      ? ctx.sessionId
      : `pi-${randomUUID().slice(0, 12)}`;
    const sessionsDir = ctx.isolatedDir
      ? path.join(ctx.isolatedDir, "sessions")
      : (ctx.env.PI_CODING_AGENT_SESSION_DIR?.trim() || path.join(resolvePiAgentDir(ctx.env), "sessions"));
    fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });

    const safeFileId = sanitizePiSessionIdForFile(preSessionId);
    const defaultSessionFile = path.resolve(sessionsDir, `${safeFileId}.jsonl`);
    const resolvedSessionsDir = path.resolve(sessionsDir);
    const safeSessionFile = defaultSessionFile.startsWith(`${resolvedSessionsDir}${path.sep}`)
      ? defaultSessionFile
      : path.resolve(resolvedSessionsDir, `pi-${randomUUID().slice(0, 12)}.jsonl`);
    const sessionFile = ctx.action !== "open_new" && ctx.sessionFile
      ? ctx.sessionFile
      : safeSessionFile;

    const args = buildPiArgs(ctx, sessionFile);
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
          sessionFile,
          stderr: "",
          waitingUser: false,
          errorDetail: detail,
        }),
        abort: () => {},
      };
    }

    let stderr = "";
    let waitingUser = false;
    let errorDetail: string | null = null;
    let piTurnError = false;
    let assistantText = "";
    let observedModel: string | undefined;
    let registeredSid: string | null = ctx.sessionId;
    let resolvedDelivery = false;
    let resolveDelivery!: (ack: DriverDeliveryAck) => void;
    const delivered = new Promise<DriverDeliveryAck>(resolve => { resolveDelivery = resolve; });

    const streamReceipts = new Map<string, Usage>();
    let anonymousReceiptCounter = 0;

    const settleDelivery = (ack: DriverDeliveryAck) => {
      if (resolvedDelivery) return;
      resolvedDelivery = true;
      clearTimeout(deliveryTimer);
      resolveDelivery(ack);
    };

    const ackSession = (sid: string, strictHeader: boolean) => {
      if (sid !== registeredSid) {
        registeredSid = sid;
        ctx.onSessionObserved?.(sid);
      }
      if (!resolvedDelivery) {
        if (strictHeader && ctx.action !== "open_new" && ctx.sessionId && sid !== ctx.sessionId) {
          terminateChildProcessGracefully(child, detached);
          settleDelivery({ status: "delivery_uncertain", detail: `resume returned session ${sid} instead of ${ctx.sessionId}` });
          return;
        }
        settleDelivery({ status: "delivered", sessionId: sid, sessionFile });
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

      if (rec.type === "session") {
        const sid = typeof rec.id === "string" && rec.id.trim()
          ? rec.id.trim()
          : typeof rec.sessionId === "string" && rec.sessionId.trim()
            ? rec.sessionId.trim()
            : preSessionId;
        ackSession(sid, true);
        return;
      }

      if (rec.type === "error") {
        const msg = typeof rec.message === "string"
          ? rec.message
          : isPlainObject(rec.error) && typeof rec.error.message === "string"
            ? rec.error.message
            : null;
        if (msg) errorDetail = msg;
        piTurnError = true;
        return;
      }

      if (rec.type === "message_end" && isPlainObject(rec.message)) {
        if (!resolvedDelivery) ackSession(registeredSid ?? preSessionId, false);
        const msg = rec.message;
        if (msg.role === "assistant") {
          const text = extractTextFromContent(msg.content);
          if (text.trim()) assistantText = text;
          const m = formatPiModel(msg);
          if (m) observedModel = m;
          const parsed = parseFlexibleUsage(msg.usage);
          if (parsed) {
            const key = typeof msg.responseId === "string" && msg.responseId.trim()
              ? `response:${msg.provider ?? ""}:${msg.responseId.trim()}`
              : `msg:${++anonymousReceiptCounter}`;
            const prior = streamReceipts.get(key);
            streamReceipts.set(key, prior ? mergeMaxUsage(prior, parsed) : parsed);
          }
          if (msg.stopReason === "error" || msg.stopReason === "aborted") {
            piTurnError = true;
            errorDetail = typeof msg.errorMessage === "string" && msg.errorMessage.trim()
              ? msg.errorMessage.trim()
              : `pi assistant stopped with ${msg.stopReason}`;
          }
        } else if (msg.role === "toolResult" && msg.usage != null) {
          const parsed = parseFlexibleUsage(msg.usage);
          if (parsed) {
            const key = typeof rec.id === "string" && rec.id.trim()
              ? `entry:${rec.id.trim()}`
              : `tool:${++anonymousReceiptCounter}`;
            const prior = streamReceipts.get(key);
            streamReceipts.set(key, prior ? mergeMaxUsage(prior, parsed) : parsed);
          }
        }
        return;
      }

      if (
        rec.type === "compaction_end" ||
        rec.type === "auto_compaction_end" ||
        rec.type === "compaction" ||
        rec.type === "branch_summary" ||
        rec.type === "usage"
      ) {
        const rawUsage = rec.usage ?? (isPlainObject(rec.result) ? rec.result.usage : undefined);
        const parsed = parseFlexibleUsage(rawUsage);
        if (parsed) {
          const key = typeof rec.id === "string" && rec.id.trim()
            ? `entry:${rec.id.trim()}`
            : `extra:${rec.type}:${++anonymousReceiptCounter}`;
          const prior = streamReceipts.get(key);
          streamReceipts.set(key, prior ? mergeMaxUsage(prior, parsed) : parsed);
        }
        return;
      }

      if (
        rec.type === "agent_start" ||
        rec.type === "turn_start" ||
        rec.type === "message_start" ||
        rec.type === "turn_end" ||
        rec.type === "agent_end"
      ) {
        if (!resolvedDelivery) ackSession(registeredSid ?? preSessionId, false);
      }
    };

    const done = new Promise<DriverTurnOutcome>(resolve => {
      let settled = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(execTimer);
        if (lineBuf) { handleCompleteLine(lineBuf); lineBuf = ""; }

        let streamUsage: Usage | null = null;
        if (streamReceipts.size > 0) {
          streamUsage = { ...ZERO_USAGE };
          for (const r of streamReceipts.values()) {
            streamUsage.input += r.input;
            streamUsage.cacheRead += r.cacheRead;
            streamUsage.cacheWrite += r.cacheWrite;
            streamUsage.output += r.output;
          }
        }

        const detail = spawnErr ?? errorDetail ?? (stderr.trim().split(/\r?\n/).slice(-2).join(" ") || null);
        if (!resolvedDelivery) {
          const unavailable = Boolean(spawnErr || (detail && AUTH_OR_UNAVAILABLE_RE.test(detail)));
          settleDelivery(
            unavailable
              ? { status: "target_unavailable", detail: detail ?? "engine unavailable" }
              : { status: "delivery_uncertain", detail: detail ?? `exited (${code ?? signal ?? "unknown"}) before session ack` },
          );
        }

        const effectiveCode = piTurnError && code === 0 ? 1 : code;
        resolve({
          code: effectiveCode,
          signal,
          timedOut: execTimedOut,
          assistantText,
          hasReply: !piTurnError && assistantText.trim().length > 0,
          usage: streamUsage,
          sessionId: registeredSid,
          sessionFile,
          ...(observedModel ? { model: observedModel } : {}),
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

  async reconcilePostTurn({ dispatchId, sessionFile }) {
    if (!sessionFile || !fs.existsSync(sessionFile)) {
      return { dispatchMarkerFound: false, vendorUsage: null, sessionFiles: [] };
    }
    let vendorUsage: Usage | null = null;
    let model: string | undefined;
    let contextTokens: number | undefined;
    try {
      const text = await readFile(sessionFile, "utf8");
      const parsed = parsePiSessionFileUsage(text);
      vendorUsage = parsed.usage;
      model = parsed.model;
      contextTokens = parsed.contextTokens;
    } catch { /* ignore */ }
    return {
      dispatchMarkerFound: verifyDispatchMarkerInFiles([sessionFile], dispatchId),
      vendorUsage,
      sessionFiles: [sessionFile],
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(model ? { model } : {}),
    };
  },
};
