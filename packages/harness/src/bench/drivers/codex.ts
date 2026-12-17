import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readNativeSession, readNativeSessionCard } from "../../native/index.js";
import { tokens as weightedTokens } from "../../scheduler/kernel.js";
import type { Usage } from "../../scheduler/types.js";
import { createEngineStreamUsage, readCodexRolloutUsage } from "../../usage/index.js";
import {
  AUTH_OR_UNAVAILABLE_RE,
  isPlainObject,
  isWaitingUserProtocolEvent,
  parseJsonObject,
  probeBinaryVersion,
  rawUsageTotal,
  safeCleanupDir,
  subtractUsage,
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

const CODEX_CAPABILITIES: RealEngineCapabilities = {
  transport: "native-cli",
  supportsResume: true,
  supportsIsolatedHome: true,
  supportsNativeUsageAudit: true,
  supportsModelSelection: true,
};

export function findCodexRolloutFile(sessionId: string, codexHome: string, aroundMs: number): string | null {
  const sessionsRoot = path.join(codexHome, "sessions");
  for (const offset of [0, -1, 1]) {
    const d = new Date(aroundMs + offset * 86_400_000);
    for (const [y, m, day] of [
      [d.getFullYear(), d.getMonth() + 1, d.getDate()],
      [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()],
    ]) {
      const dir = path.join(sessionsRoot, String(y), String(m).padStart(2, "0"), String(day).padStart(2, "0"));
      if (!fs.existsSync(dir)) continue;
      const hit = fs.readdirSync(dir).find(name => name.endsWith(`-${sessionId}.jsonl`) || name === `${sessionId}.jsonl`);
      if (hit) return path.join(dir, hit);
    }
  }
  const walk = (dir: string, depth: number): string | null => {
    if (depth > 4 || !fs.existsSync(dir)) return null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && (entry.name.endsWith(`-${sessionId}.jsonl`) || entry.name === `${sessionId}.jsonl`)) return full;
      if (entry.isDirectory()) {
        const found = walk(full, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(sessionsRoot, 0);
}

export function prepareIsolatedCodexHome(sourceCodexHome: string, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexting-${prefix}-`));
  fs.chmodSync(dir, 0o700);
  fs.mkdirSync(path.join(dir, "sessions"), { recursive: true, mode: 0o700 });
  for (const name of ["auth.json", "config.toml"]) {
    const src = path.join(sourceCodexHome, name);
    if (fs.existsSync(src)) {
      const dst = path.join(dir, name);
      fs.copyFileSync(src, dst);
      try { fs.chmodSync(dst, 0o600); } catch { /* ignore */ }
    }
  }
  return dir;
}

function buildCodexArgs(ctx: DriverTurnContext): string[] {
  const effort = ctx.codexReasoningEffort ?? "low";
  const common = [
    "--json",
    "--skip-git-repo-check",
    "--ignore-user-config",
    "-c", `model_reasoning_effort="${effort}"`,
    "-c", 'approval_policy="never"',
    ...(ctx.model ? ["-m", ctx.model] : []),
  ];
  if (ctx.action !== "open_new" && ctx.sessionId) {
    return ["exec", "resume", ...common, "-c", 'sandbox_mode="workspace-write"', ctx.sessionId, ctx.decoratedPrompt];
  }
  return ["exec", ...common, "-C", ctx.workspaceDir, "-s", "workspace-write", ctx.decoratedPrompt];
}

export const codexDriver: RealEngineDriver = {
  id: "codex",
  defaultBin: "codex",
  binEnvKeys: ["HARNESS_CODEX_BIN", "NEXTING_CODEX_BIN"],
  capabilities: CODEX_CAPABILITIES,

  probeVersion(bin: string, env: NodeJS.ProcessEnv): string | null {
    return probeBinaryVersion(bin, env);
  },

  probeReadiness(bin: string, env: NodeJS.ProcessEnv): boolean {
    try {
      const out = execFileSync(bin, ["login", "status"], {
        env,
        encoding: "utf8",
        timeout: 8_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return /logged in/i.test(out);
    } catch {
      return Boolean(env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim());
    }
  },

  prepareIsolatedEnv(ctx: DriverIsolationContext): DriverIsolatedEnv {
    const safeId = ctx.taskId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
    const prefix = ctx.mode === "fresh" ? `codex-fresh-${safeId}` : "codex-next";
    const dir = prepareIsolatedCodexHome(ctx.sourceDir, prefix);
    return {
      dir,
      env: { ...ctx.env, CODEX_HOME: dir },
      cleanup: () => safeCleanupDir(dir),
    };
  },

  async readBaselineUsage({ sessionId, configDir, isolatedDir, startedAt }) {
    const effectiveCodexHome = isolatedDir ?? configDir;
    const existingRollout = findCodexRolloutFile(sessionId, effectiveCodexHome, startedAt);
    if (!existingRollout) return null;
    return (await readCodexRolloutUsage(existingRollout)).usage;
  },

  executeTurn(ctx: DriverTurnContext): DriverTurnHandle {
    const args = buildCodexArgs(ctx);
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
          usageIsCumulative: true,
          sessionId: null,
          stderr: "",
          waitingUser: false,
          errorDetail: detail,
        }),
        abort: () => {},
      };
    }

    const streamUsage = createEngineStreamUsage("codex");
    let stderr = "";
    let waitingUser = false;
    let hasReply = false;
    let errorDetail: string | null = null;
    let assistantText = "";
    let registeredSid: string | null = ctx.sessionId;
    let resolvedDelivery = false;
    let resolveDelivery!: (ack: DriverDeliveryAck) => void;
    const delivered = new Promise<DriverDeliveryAck>(resolve => { resolveDelivery = resolve; });

    const settleDelivery = (ack: DriverDeliveryAck) => {
      if (resolvedDelivery) return;
      resolvedDelivery = true;
      clearTimeout(deliveryTimer);
      resolveDelivery(ack);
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
      streamUsage.observe(rec);

      if ((rec.type === "item.completed" || rec.type === "item.updated") && isPlainObject(rec.item)) {
        const item = rec.item;
        if (rec.type === "item.completed" && (item.type === "agent_message" || (item.type === "message" && item.role === "assistant"))) {
          hasReply = typeof item.text === "string" && item.text.trim().length > 0;
        }
        if ((item.type === "agent_message" || item.type === "message") && typeof item.text === "string" && item.text.trim()) {
          assistantText = item.text;
        }
      }
      if (rec.type === "turn.failed" || rec.type === "error") {
        const msg = typeof rec.message === "string"
          ? rec.message
          : isPlainObject(rec.error) && typeof rec.error.message === "string"
            ? rec.error.message
            : null;
        if (msg) errorDetail = msg;
      }

      const sid = rec.type === "thread.started" && typeof rec.thread_id === "string" && rec.thread_id.trim()
        ? rec.thread_id.trim()
        : null;
      if (sid) {
        if (sid !== registeredSid) {
          registeredSid = sid;
          ctx.onSessionObserved?.(sid);
        }
        if (!resolvedDelivery) {
          if (ctx.action !== "open_new" && ctx.sessionId && sid !== ctx.sessionId) {
            terminateChildProcessGracefully(child, detached);
            settleDelivery({ status: "delivery_uncertain", detail: `resume returned session ${sid} instead of ${ctx.sessionId}` });
            return;
          }
          settleDelivery({ status: "delivered", sessionId: sid });
        }
      }
    };

    const done = new Promise<DriverTurnOutcome>(resolve => {
      let settled = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(execTimer);
        if (lineBuf) { handleCompleteLine(lineBuf); lineBuf = ""; }
        const parsed = streamUsage.result();
        if (parsed.nativeSessionId && parsed.nativeSessionId !== registeredSid) {
          registeredSid = parsed.nativeSessionId;
          ctx.onSessionObserved?.(parsed.nativeSessionId);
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
        resolve({
          code,
          signal,
          timedOut: execTimedOut,
          assistantText,
          hasReply,
          usage: parsed.usage,
          usageIsCumulative: true,
          sessionId: registeredSid,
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

  async reconcilePostTurn({ dispatchId, sessionId, computerId, configDir, isolatedDir, finishedAt }) {
    const effectiveCodexHome = isolatedDir ?? configDir;
    const rollout = findCodexRolloutFile(sessionId, effectiveCodexHome, finishedAt);
    let vendorUsage: Usage | null = null;
    let observedModel: string | undefined;
    let contextTokens: number | undefined;
    const sessionFiles = rollout ? [rollout] : [];
    if (rollout) {
      try { vendorUsage = (await readCodexRolloutUsage(rollout)).usage; } catch { /* ignore */ }
      try {
        const read = await readNativeSession(rollout, { engine: "codex", computerId });
        if (read.model) observedModel = read.model;
      } catch { /* ignore */ }
      try {
        const card = await readNativeSessionCard(rollout, { engine: "codex", computerId, testRegistryPath: null });
        if (card && card.contextTokens > 0) contextTokens = card.contextTokens;
      } catch { /* ignore */ }
    }
    return {
      dispatchMarkerFound: sessionFiles.length > 0 && verifyDispatchMarkerInFiles(sessionFiles, dispatchId),
      vendorUsage,
      sessionFiles,
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(observedModel ? { model: observedModel } : {}),
    };
  },

  async generateTurnEndBrief(ctx) {
    const startedAt = Date.now();
    const effectiveCodexHome = ctx.isolatedDir ?? ctx.configDir;
    let priorVendorUsage: Usage = { ...ZERO_USAGE };
    try {
      const existingRollout = findCodexRolloutFile(ctx.sessionId, effectiveCodexHome, startedAt);
      if (existingRollout) priorVendorUsage = (await readCodexRolloutUsage(existingRollout)).usage;
    } catch { /* ignore */ }

    const effort = ctx.codexReasoningEffort ?? "low";
    const args = [
      "exec", "resume",
      "--json",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "-c", `model_reasoning_effort="${effort}"`,
      "-c", 'approval_policy="never"',
      "-c", 'sandbox_mode="read-only"',
      ...(ctx.model ? ["-m", ctx.model] : []),
      ctx.sessionId,
      ctx.prompt,
    ];

    const streamUsage = createEngineStreamUsage("codex");
    const assistantChunks: string[] = [];
    const fin = await new Promise<{ code: number | null; usage: Usage | null }>(resolve => {
      const detached = process.platform !== "win32";
      const child = spawn(ctx.bin, args, { cwd: ctx.workspaceDir, env: ctx.env, stdio: ["ignore", "pipe", "pipe"], detached });
      let lineBuf = "";
      const timer = setTimeout(() => { terminateChildProcessGracefully(child, detached); }, Math.min(120_000, ctx.executionTimeoutMs));
      const onLine = (line: string) => {
        const rec = parseJsonObject(line);
        if (!rec) return;
        streamUsage.observe(rec);
        if (rec.type === "item.completed" && isPlainObject(rec.item)) {
          const item = rec.item;
          if ((item.type === "agent_message" || item.type === "message") && typeof item.text === "string" && item.text.trim()) {
            assistantChunks.push(item.text.trim());
          }
        }
      };
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        lineBuf += chunk;
        const lines = lineBuf.split("\n");
        lineBuf = lines.pop() ?? "";
        for (const l of lines) onLine(l);
      });
      child.on("error", () => { clearTimeout(timer); resolve({ code: null, usage: null }); });
      child.on("close", code => {
        clearTimeout(timer);
        if (lineBuf) onLine(lineBuf);
        resolve({ code, usage: streamUsage.result().usage });
      });
    });

    const finishedAt = Date.now();
    let postVendorUsage: Usage | null = null;
    const rollout = findCodexRolloutFile(ctx.sessionId, effectiveCodexHome, finishedAt);
    if (rollout) {
      try { postVendorUsage = (await readCodexRolloutUsage(rollout)).usage; } catch { /* ignore */ }
    }
    const turnVendorUsage = postVendorUsage ? subtractUsage(postVendorUsage, priorVendorUsage) : null;
    let streamTurnUsage: Usage | null = fin.usage;
    if (fin.usage) {
      const priorCum = ctx.priorCumulativeStreamUsage;
      if (priorCum && rawUsageTotal(fin.usage) >= rawUsageTotal(priorCum)) {
        streamTurnUsage = subtractUsage(fin.usage, priorCum);
      }
      ctx.onCumulativeStreamUsage?.(fin.usage);
    }
    const usage = streamTurnUsage ?? turnVendorUsage ?? ZERO_USAGE;
    const vendorTokens = turnVendorUsage ? weightedTokens(turnVendorUsage) : undefined;
    const briefText = assistantChunks.at(-1)?.trim() ?? "";
    if (fin.code !== 0 || !briefText) return null;
    return { briefText, usage, ...(vendorTokens !== undefined ? { vendorTokens } : {}) };
  },
};
