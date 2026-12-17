import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readNativeSessionCard } from "../../native/index.js";
import { createEngineStreamUsage, readClaudeTranscriptUsage } from "../../usage/index.js";
import {
  AUTH_OR_UNAVAILABLE_RE,
  extractTextFromContent,
  isPlainObject,
  isWaitingUserProtocolEvent,
  parseJsonObject,
  probeBinaryVersion,
  terminateChildProcessGracefully,
  verifyDispatchMarkerInFiles,
} from "./shared.js";
import type {
  DriverDeliveryAck,
  DriverTurnContext,
  DriverTurnHandle,
  DriverTurnOutcome,
  RealEngineCapabilities,
  RealEngineDriver,
} from "./types.js";

const CLAUDE_CAPABILITIES: RealEngineCapabilities = {
  transport: "native-cli",
  supportsResume: true,
  supportsIsolatedHome: false,
  supportsNativeUsageAudit: true,
  supportsModelSelection: true,
};

function claudeProjectDirs(root: string, claudeConfigDir: string): string[] {
  const projects = path.join(claudeConfigDir, "projects");
  const candidates = new Set<string>([root]);
  try { candidates.add(fs.realpathSync.native(root)); } catch { /* ignore */ }
  return [...candidates].map(p => path.join(projects, p.replace(/[^a-zA-Z0-9]/g, "-")));
}

export function findClaudeTranscriptFiles(root: string, sessionId: string, claudeConfigDir: string): string[] {
  const primary = claudeProjectDirs(root, claudeConfigDir)
    .map(dir => path.join(dir, `${sessionId}.jsonl`))
    .find(file => fs.existsSync(file));
  if (!primary) return [];
  const subDir = path.join(path.dirname(primary), sessionId, "subagents");
  const subs = fs.existsSync(subDir)
    ? fs.readdirSync(subDir).filter(name => name.endsWith(".jsonl")).map(name => path.join(subDir, name))
    : [];
  return [primary, ...subs];
}

function buildClaudeArgs(ctx: DriverTurnContext): string[] {
  const args = [
    "-p", ctx.decoratedPrompt,
    "--output-format", "stream-json",
    "--verbose",
    "--permission-mode", "acceptEdits",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--disable-slash-commands",
    ...(ctx.model ? ["--model", ctx.model] : []),
  ];
  if (ctx.action !== "open_new" && ctx.sessionId) {
    args.push("--resume", ctx.sessionId);
  }
  return args;
}

export const claudeCodeDriver: RealEngineDriver = {
  id: "cc",
  defaultBin: "claude",
  binEnvKeys: ["HARNESS_CLAUDE_BIN", "NEXTING_CC_CLAUDE_BIN"],
  capabilities: CLAUDE_CAPABILITIES,

  probeVersion(bin: string, env: NodeJS.ProcessEnv): string | null {
    return probeBinaryVersion(bin, env);
  },

  probeReadiness(bin: string, env: NodeJS.ProcessEnv): boolean {
    try {
      const out = execFileSync(bin, ["auth", "status"], {
        env,
        encoding: "utf8",
        timeout: 8_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const parsed = JSON.parse(out) as { loggedIn?: unknown };
      return parsed.loggedIn === true;
    } catch {
      return Boolean(env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || env.CLAUDE_CODE_OAUTH_TOKEN?.trim());
    }
  },

  async readBaselineUsage({ workspaceDir, sessionId, configDir }) {
    const files = findClaudeTranscriptFiles(workspaceDir, sessionId, configDir);
    if (files.length === 0) return null;
    return (await readClaudeTranscriptUsage(files)).usage;
  },

  executeTurn(ctx: DriverTurnContext): DriverTurnHandle {
    const args = buildClaudeArgs(ctx);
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

    const streamUsage = createEngineStreamUsage("cc");
    let stderr = "";
    let waitingUser = false;
    let hasReply = false;
    let errorDetail: string | null = null;
    let assistantText = "";
    let observedModel: string | undefined;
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

      if (rec.type === "assistant" && isPlainObject(rec.message)) {
        const text = extractTextFromContent(rec.message.content);
        if (text.trim()) assistantText = text;
        if (typeof rec.message.model === "string" && rec.message.model.trim() && rec.message.model !== "<synthetic>") {
          observedModel = rec.message.model.trim();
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
      if (rec.type === "result") {
        hasReply = rec.is_error !== true && typeof rec.result === "string" && rec.result.trim().length > 0;
        if (rec.is_error === true && typeof rec.result === "string") {
          errorDetail = rec.result;
        } else if (typeof rec.result === "string" && rec.result.trim()) {
          assistantText = rec.result;
        }
      }

      const sid = typeof rec.session_id === "string" && rec.session_id.trim() ? rec.session_id.trim() : null;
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
          sessionId: registeredSid,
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

  async reconcilePostTurn({ dispatchId, sessionId, workspaceDir, computerId, configDir }) {
    const files = findClaudeTranscriptFiles(workspaceDir, sessionId, configDir);
    let vendorUsage = null;
    let contextTokens: number | undefined;
    if (files.length > 0) {
      try { vendorUsage = (await readClaudeTranscriptUsage(files)).usage; } catch { /* ignore */ }
      try {
        const card = await readNativeSessionCard(files[0]!, { engine: "cc", computerId, testRegistryPath: null });
        if (card && card.contextTokens > 0) contextTokens = card.contextTokens;
      } catch { /* ignore */ }
    }
    return {
      dispatchMarkerFound: files.length > 0 && verifyDispatchMarkerInFiles(files, dispatchId),
      vendorUsage,
      sessionFiles: files,
      ...(contextTokens !== undefined ? { contextTokens } : {}),
    };
  },
};
