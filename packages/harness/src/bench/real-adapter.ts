import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DeliveryOutcome, DeliveryTarget, DispatchAction } from "../dispatch.js";
import { readNativeSession, readNativeSessionCard } from "../native/index.js";
import { tokens as weightedTokens } from "../scheduler/kernel.js";
import type { SchedulerEngineId, Usage } from "../scheduler/types.js";
import { defaultTestRegistryPath, registerTestSessions } from "../test-registry.js";
import { createEngineStreamUsage, readClaudeTranscriptUsage, readCodexRolloutUsage, type NativeUsageReport } from "../usage/index.js";
import type { ExecutionOutcome, HumanInterventionKind } from "./artifacts.js";
import type { BenchEngineAdapter, BenchExecution } from "./runner.js";
import type { BenchMode, BenchTask } from "./tasks.js";

export type RealBenchEngineId = "cc" | "codex";

export type RealBenchAdapterOptions = {
  engines?: readonly RealBenchEngineId[];
  computerId?: string;
  claudeBin?: string;
  codexBin?: string;
  claudeModel?: string;
  codexModel?: string;
  codexReasoningEffort?: string;
  claudeConfigDir?: string;
  codexHome?: string;
  /**
   * Isolate CODEX_HOME per fresh task and per next run (copying only auth/config with empty sessions/)
   * so benchmark tasks cannot read host or sibling-mode rollout logs. Defaults to true when codexHome is omitted.
   */
  isolateCodexHome?: boolean;
  testRegistryPath?: string | null;
  deliveryTimeoutMs?: number;
  executionTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
};

type LiveRun = {
  dispatchId: string;
  engine: RealBenchEngineId;
  action: DispatchAction;
  workspaceDir: string;
  computerId: string;
  startedAt: number;
  sessionId: string;
  effectiveCodexHome: string;
  priorVendorUsage: Usage;
  child: ChildProcess;
  done: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    usage: Usage | null;
    stderr: string;
    waitingUser: boolean;
    hasReply: boolean;
    errorDetail: string | null;
  }>;
};

const ZERO_USAGE: Usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

function subtractUsage(post: Usage, pre: Usage): Usage {
  return {
    input: Math.max(0, post.input - pre.input),
    cacheRead: Math.max(0, post.cacheRead - pre.cacheRead),
    cacheWrite: Math.max(0, post.cacheWrite - pre.cacheWrite),
    output: Math.max(0, post.output - pre.output),
  };
}
const DEFAULT_DELIVERY_TIMEOUT_MS = 45_000;
const DEFAULT_EXECUTION_TIMEOUT_MS = 360_000;
const AUTH_OR_UNAVAILABLE_RE = /not logged in|login required|please log ?in|authentication|unauthori[sz]ed|\b401\b|missing[_ ]credential|no api key|command not found|enoent/i;
const WAITING_USER_EVENT_TYPES = new Set([
  "approval_request",
  "approval/requested",
  "permission_request",
  "permission/requested",
  "question/requested",
  "user_input_request",
  "input_required",
]);

function isWaitingUserProtocolEvent(rec: Record<string, unknown>): boolean {
  const type = typeof rec.type === "string" ? rec.type.toLowerCase() : "";
  if (WAITING_USER_EVENT_TYPES.has(type)) return true;
  if (type === "item.started" || type === "item.completed") {
    const item = rec.item && typeof rec.item === "object" ? (rec.item as Record<string, unknown>) : null;
    const itemType = typeof item?.type === "string" ? item.type.toLowerCase() : "";
    if (WAITING_USER_EVENT_TYPES.has(itemType)) return true;
  }
  if (type === "result" && rec.subtype === "input_required") return true;
  return false;
}

function claudeProjectDirs(root: string, claudeConfigDir: string): string[] {
  const projects = path.join(claudeConfigDir, "projects");
  const candidates = new Set<string>([root]);
  try { candidates.add(fs.realpathSync.native(root)); } catch { /* ignore */ }
  return [...candidates].map(p => path.join(projects, p.replace(/[^a-zA-Z0-9]/g, "-")));
}

function findClaudeTranscriptFiles(root: string, sessionId: string, claudeConfigDir: string): string[] {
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

function findCodexRolloutFile(sessionId: string, codexHome: string, aroundMs: number): string | null {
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
  // Fallback scan in case rollout was placed outside today's date folder (e.g. fake CLI tests or resumed older thread).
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

function verifyDispatchMarkerInFiles(files: readonly string[], dispatchId: string): boolean {
  const needle = `id=${dispatchId}`;
  for (const file of files) {
    try {
      const text = fs.readFileSync(file, "utf8");
      if (text.includes(needle)) return true;
    } catch { /* ignore */ }
  }
  return false;
}

export function parseGitPorcelainChangedFiles(out: string): string[] {
  const trimmedEnd = out.trimEnd();
  if (!trimmedEnd) return [];
  const files: string[] = [];
  for (const line of trimmedEnd.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const body = line.slice(3).trim();
    const target = (body.includes(" -> ") ? body.split(" -> ").pop()! : body).replace(/^"|"$/g, "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (target === "node_modules" || target.endsWith("/node_modules")) continue;
    if (target && !files.includes(target)) files.push(target);
  }
  return files;
}

function readGitChangedFiles(workspaceDir: string): string[] {
  try {
    const out = execFileSync("git", ["status", "--porcelain=v1", "-uall"], {
      cwd: workspaceDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parseGitPorcelainChangedFiles(out);
  } catch {
    return [];
  }
}

function prepareIsolatedCodexHome(sourceCodexHome: string, prefix: string): string {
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

export function probeRealCliVersions(options: { claudeBin?: string; codexBin?: string; env?: NodeJS.ProcessEnv } = {}): Partial<Record<RealBenchEngineId, string>> {
  const env = options.env ?? process.env;
  const out: Partial<Record<RealBenchEngineId, string>> = {};
  for (const [id, bin] of [["cc", options.claudeBin ?? "claude"], ["codex", options.codexBin ?? "codex"]] as const) {
    try {
      const text = execFileSync(bin, ["--version"], { env, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
      if (text) out[id] = text.split(/\r?\n/)[0]!.trim();
    } catch { /* engine binary absent */ }
  }
  return out;
}

export function probeRealEngineReadiness(
  engine: RealBenchEngineId,
  options: { claudeBin?: string; codexBin?: string; env?: NodeJS.ProcessEnv } = {},
): boolean {
  const env = options.env ?? process.env;
  if (engine === "codex") {
    const bin = options.codexBin ?? "codex";
    try {
      const out = execFileSync(bin, ["login", "status"], { env, encoding: "utf8", timeout: 8_000, stdio: ["ignore", "pipe", "pipe"] });
      return /logged in/i.test(out);
    } catch {
      return Boolean(env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim());
    }
  }
  const bin = options.claudeBin ?? "claude";
  try {
    const out = execFileSync(bin, ["auth", "status"], { env, encoding: "utf8", timeout: 8_000, stdio: ["ignore", "pipe", "pipe"] });
    const parsed = JSON.parse(out) as { loggedIn?: unknown };
    return parsed.loggedIn === true;
  } catch {
    return Boolean(env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || env.CLAUDE_CODE_OAUTH_TOKEN?.trim());
  }
}

function buildEngineCommand(
  engine: RealBenchEngineId,
  opts: {
    bin: string;
    action: DispatchAction;
    sessionId: string | null;
    workspaceDir: string;
    decoratedPrompt: string;
    model?: string;
    codexReasoningEffort?: string;
  },
): { bin: string; args: string[] } {
  if (engine === "codex") {
    const effort = opts.codexReasoningEffort ?? "low";
    const common = [
      "--json",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "-c", `model_reasoning_effort="${effort}"`,
      "-c", 'approval_policy="never"',
      ...(opts.model ? ["-m", opts.model] : []),
    ];
    if (opts.action !== "open_new" && opts.sessionId) {
      return {
        bin: opts.bin,
        args: ["exec", "resume", ...common, "-c", 'sandbox_mode="workspace-write"', opts.sessionId, opts.decoratedPrompt],
      };
    }
    return {
      bin: opts.bin,
      args: ["exec", ...common, "-C", opts.workspaceDir, "-s", "workspace-write", opts.decoratedPrompt],
    };
  }
  const ccArgs = [
    "-p", opts.decoratedPrompt,
    "--output-format", "stream-json",
    "--verbose",
    "--permission-mode", "acceptEdits",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--disable-slash-commands",
    ...(opts.model ? ["--model", opts.model] : []),
  ];
  if (opts.action !== "open_new" && opts.sessionId) {
    ccArgs.push("--resume", opts.sessionId);
  }
  return { bin: opts.bin, args: ccArgs };
}

/**
 * Real benchmark engine adapter for Claude Code (`cc`) and Codex (`codex`).
 *
 * - Runs with session persistence enabled so `next` mode truly resumes warm native sessions and
 *   red line 5 reconciles against the vendor's own transcript / rollout file.
 * - Registers every workspace root and newly observed native session id in the machine test
 *   registry immediately so benchmark sessions never leak into real user session snapshots.
 * - Waits asynchronously in `deliver()` until the engine acknowledges the real native session id
 *   (and rejects session mismatches on resume), then awaits completion in `execute()`.
 * - Books usage even on failed or timed-out turns and reconciles per-task vendor usage by time
 *   window so resumed multi-task sessions reconcile cleanly.
 */
export function createRealBenchAdapter(options: RealBenchAdapterOptions = {}): BenchEngineAdapter {
  const env = options.env ?? process.env;
  const engines: readonly RealBenchEngineId[] = options.engines && options.engines.length > 0 ? options.engines : ["codex", "cc"];
  const computerId = options.computerId ?? os.hostname();
  const claudeBin = options.claudeBin ?? env.HARNESS_CLAUDE_BIN ?? "claude";
  const codexBin = options.codexBin ?? env.HARNESS_CODEX_BIN ?? "codex";
  const claudeConfigDir = options.claudeConfigDir ?? env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
  const codexHome = options.codexHome ?? env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
  const isolateCodexHome = options.isolateCodexHome ?? (options.codexHome === undefined && !env.CODEX_HOME);
  const testRegistryPath = options.testRegistryPath === undefined ? defaultTestRegistryPath(env) : options.testRegistryPath;
  const deliveryTimeoutMs = options.deliveryTimeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
  const executionTimeoutMs = options.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
  const liveRuns = new Map<string, LiveRun>();
  // `codex exec resume --json` emits the thread's cumulative usage in `turn.completed.usage`;
  // track the last cumulative stream total per Codex session so resumed turns book only their own delta.
  const codexCumulativeStreamUsage = new Map<string, Usage>();
  let nextModeCodexHome: string | null = null;
  const codexHomeBySession = new Map<string, string>();

  const resolveEffectiveCodexHome = (mode: BenchMode, taskId: string, resumeSessionId: string | null): string => {
    if (!isolateCodexHome) return codexHome;
    if (resumeSessionId && codexHomeBySession.has(resumeSessionId)) {
      return codexHomeBySession.get(resumeSessionId)!;
    }
    if (mode === "fresh") {
      const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
      return prepareIsolatedCodexHome(codexHome, `codex-fresh-${safeId}`);
    }
    if (!nextModeCodexHome) {
      nextModeCodexHome = prepareIsolatedCodexHome(codexHome, "codex-next");
    }
    return nextModeCodexHome;
  };

  const register = (additions: { roots?: string[]; sessionIds?: string[] }) => {
    if (testRegistryPath) registerTestSessions(testRegistryPath, additions);
  };

  const name = engines.length === 1 ? engines[0]! : `real(${engines.join("+")})`;

  return {
    name,
    engines,
    computerId,
    createsNativeSessions: true,

    async deliver(target: DeliveryTarget & { mode: BenchMode; task: BenchTask; workspaceDir?: string }): Promise<DeliveryOutcome> {
      const engine = target.engine;
      if (engine !== "cc" && engine !== "codex") {
        return { status: "target_unavailable", detail: `real bench adapter does not support engine ${engine}` };
      }
      if (!engines.includes(engine)) {
        return { status: "target_unavailable", detail: `engine ${engine} is not enabled on this adapter` };
      }
      const workspaceDir = target.workspaceDir ?? target.task.workspaceDir;
      if (!fs.existsSync(workspaceDir)) {
        return { status: "target_unavailable", detail: `workspace directory does not exist: ${workspaceDir}` };
      }
      register({ roots: [workspaceDir] });

      const bin = engine === "codex" ? codexBin : claudeBin;
      const model = engine === "codex" ? options.codexModel : options.claudeModel;
      const cmd = buildEngineCommand(engine, {
        bin,
        action: target.action,
        sessionId: target.sessionId,
        workspaceDir,
        decoratedPrompt: target.decoratedPrompt,
        model,
        codexReasoningEffort: options.codexReasoningEffort,
      });

      const startedAt = Date.now();
      const effectiveCodexHome = engine === "codex"
        ? resolveEffectiveCodexHome(target.mode, target.task.id, target.action !== "open_new" ? target.sessionId : null)
        : codexHome;
      const spawnEnv: NodeJS.ProcessEnv = engine === "codex" && isolateCodexHome
        ? { ...env, CODEX_HOME: effectiveCodexHome }
        : env;
      let priorVendorUsage: Usage = { ...ZERO_USAGE };
      if (target.action !== "open_new" && target.sessionId) {
        try {
          if (engine === "codex") {
            const existingRollout = findCodexRolloutFile(target.sessionId, effectiveCodexHome, startedAt);
            if (existingRollout) priorVendorUsage = (await readCodexRolloutUsage(existingRollout)).usage;
          } else {
            const existingFiles = findClaudeTranscriptFiles(workspaceDir, target.sessionId, claudeConfigDir);
            if (existingFiles.length > 0) priorVendorUsage = (await readClaudeTranscriptUsage(existingFiles)).usage;
          }
        } catch { /* fallback to zero baseline */ }
      }

      let child: ChildProcess;
      try {
        child = spawn(cmd.bin, cmd.args, { cwd: workspaceDir, env: spawnEnv, stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        return { status: "target_unavailable", detail: err instanceof Error ? err.message : String(err) };
      }

      const streamUsage = createEngineStreamUsage(engine);
      let stderr = "";
      let waitingUser = false;
      let errorDetail: string | null = null;
      let registeredSid: string | null = target.sessionId;
      let resolvedDelivery = false;
      let resolveDelivery!: (outcome: DeliveryOutcome) => void;
      const deliveryPromise = new Promise<DeliveryOutcome>(resolve => { resolveDelivery = resolve; });

      const settleDelivery = (outcome: DeliveryOutcome) => {
        if (resolvedDelivery) return;
        resolvedDelivery = true;
        clearTimeout(deliveryTimer);
        resolveDelivery(outcome);
      };

      const deliveryTimer = setTimeout(() => {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        settleDelivery({ status: "delivery_uncertain", detail: `no native session ack within ${deliveryTimeoutMs}ms` });
      }, deliveryTimeoutMs);

      let execTimedOut = false;
      const execTimer = setTimeout(() => {
        execTimedOut = true;
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
      }, executionTimeoutMs);

      let lineBuf = "";
      let hasReply = false;
      let liveRegistered = false;
      const donePromiseRef: { current?: LiveRun["done"] } = {};
      const handleCompleteLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let rec: Record<string, unknown>;
        try {
          const parsed = JSON.parse(trimmed);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
          rec = parsed as Record<string, unknown>;
        } catch {
          return;
        }
        if (isWaitingUserProtocolEvent(rec)) waitingUser = true;
        if (engine === "codex" && rec.type === "item.completed" && rec.item && typeof rec.item === "object") {
          const item = rec.item as Record<string, unknown>;
          if (item.type === "agent_message" || (item.type === "message" && item.role === "assistant")) {
            hasReply = typeof item.text === "string" && item.text.trim().length > 0;
          }
        }
        if (engine === "cc" && rec.type === "result") {
          hasReply = rec.is_error !== true && typeof rec.result === "string" && rec.result.trim().length > 0;
        }
        streamUsage.observe(rec);
        if (rec.type === "turn.failed" || rec.type === "error") {
          const msg = typeof rec.message === "string"
            ? rec.message
            : rec.error && typeof rec.error === "object" && typeof (rec.error as Record<string, unknown>).message === "string"
              ? (rec.error as Record<string, unknown>).message as string
              : null;
          if (msg) errorDetail = msg;
        }
        if (rec.type === "result" && rec.is_error === true && typeof rec.result === "string") {
          errorDetail = rec.result;
        }
        const sid = engine === "cc"
          ? (typeof rec.session_id === "string" && rec.session_id.trim() ? rec.session_id.trim() : null)
          : (rec.type === "thread.started" && typeof rec.thread_id === "string" && rec.thread_id.trim() ? rec.thread_id.trim() : null);
        if (sid) {
          if (sid !== registeredSid) {
            registeredSid = sid;
            register({ sessionIds: [sid] });
          }
          if (!resolvedDelivery) {
            if (target.action !== "open_new" && target.sessionId && sid !== target.sessionId) {
              try { child.kill("SIGTERM"); } catch { /* ignore */ }
              settleDelivery({ status: "delivery_uncertain", detail: `resume returned session ${sid} instead of ${target.sessionId}` });
              return;
            }
            const actualComputerId = target.computerId ?? computerId;
            if (!liveRegistered && donePromiseRef.current) {
              liveRegistered = true;
              if (engine === "codex") codexHomeBySession.set(sid, effectiveCodexHome);
              liveRuns.set(target.dispatchId, {
                dispatchId: target.dispatchId,
                engine,
                action: target.action,
                workspaceDir,
                computerId: actualComputerId,
                startedAt,
                sessionId: sid,
                effectiveCodexHome,
                priorVendorUsage,
                child,
                done: donePromiseRef.current,
              });
            }
            settleDelivery({
              status: "delivered",
              sessionId: sid,
              computerId: actualComputerId,
              deliveryId: `native-${engine}-${target.dispatchId}`,
            });
          }
        }
      };

      const done = new Promise<LiveRun["done"] extends Promise<infer T> ? T : never>(resolve => {
        let settled = false;
        const finish = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(execTimer);
          if (lineBuf) { handleCompleteLine(lineBuf); lineBuf = ""; }
          const parsed = streamUsage.result();
          if (parsed.nativeSessionId && parsed.nativeSessionId !== registeredSid) {
            registeredSid = parsed.nativeSessionId;
            register({ sessionIds: [parsed.nativeSessionId] });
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
            usage: parsed.usage,
            stderr,
            waitingUser,
            hasReply,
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
      donePromiseRef.current = done;

      return deliveryPromise;
    },

    async execute(input): Promise<BenchExecution> {
      const live = liveRuns.get(input.dispatchId);
      liveRuns.delete(input.dispatchId);
      if (!live) {
        return {
          outcome: "failed",
          usage: ZERO_USAGE,
          interventions: [{ kind: "execution_failed", detail: `missing live execution handle for ${input.dispatchId}` }],
        };
      }

      const fin = await live.done;
      const finishedAt = Date.now();

      let postVendorReport: NativeUsageReport | null = null;
      let nativeFiles: string[] = [];
      let contextTokens: number | undefined;
      let observedModel: string | undefined;
      if (live.engine === "codex") {
        const rollout = findCodexRolloutFile(live.sessionId, live.effectiveCodexHome, finishedAt);
        if (rollout) {
          nativeFiles = [rollout];
          try { postVendorReport = await readCodexRolloutUsage(rollout); } catch { /* ignore */ }
          try {
            const read = await readNativeSession(rollout, { engine: "codex", computerId: live.computerId });
            if (read.model) observedModel = read.model;
          } catch { /* ignore */ }
          try {
            const card = await readNativeSessionCard(rollout, { engine: "codex", computerId: live.computerId, testRegistryPath: null });
            if (card && card.contextTokens > 0) contextTokens = card.contextTokens;
          } catch { /* ignore */ }
        }
      } else {
        const files = findClaudeTranscriptFiles(live.workspaceDir, live.sessionId, claudeConfigDir);
        nativeFiles = files;
        if (files.length > 0) {
          try { postVendorReport = await readClaudeTranscriptUsage(files); } catch { /* ignore */ }
          try {
            const card = await readNativeSessionCard(files[0]!, { engine: "cc", computerId: live.computerId, testRegistryPath: null });
            if (card && card.contextTokens > 0) contextTokens = card.contextTokens;
          } catch { /* ignore */ }
        }
      }

      const turnVendorUsage = postVendorReport ? subtractUsage(postVendorReport.usage, live.priorVendorUsage) : null;
      let streamTurnUsage: Usage | null = fin.usage;
      if (live.engine === "codex" && fin.usage) {
        const priorCum = live.action !== "open_new" ? codexCumulativeStreamUsage.get(live.sessionId) : undefined;
        const rawTotal = (u: Usage) => u.input + u.cacheRead + u.cacheWrite + u.output;
        if (priorCum && rawTotal(fin.usage) >= rawTotal(priorCum)) {
          streamTurnUsage = subtractUsage(fin.usage, priorCum);
          codexCumulativeStreamUsage.set(live.sessionId, fin.usage);
        } else {
          codexCumulativeStreamUsage.set(live.sessionId, fin.usage);
        }
      }
      // If the turn failed or timed out before emitting a final stream usage record, fall back to
      // the vendor record delta for this turn so spent tokens are still booked into the ledger.
      const usage: Usage = streamTurnUsage ?? turnVendorUsage ?? ZERO_USAGE;
      const vendorTokens = turnVendorUsage ? weightedTokens(turnVendorUsage) : undefined;
      const nativeDeliveryVerified = nativeFiles.length > 0 && verifyDispatchMarkerInFiles(nativeFiles, live.dispatchId);
      const touchedFiles = readGitChangedFiles(live.workspaceDir);
      const outcome: ExecutionOutcome = fin.timedOut ? "cancelled" : fin.code === 0 ? "success" : "failed";

      const interventions: { kind: HumanInterventionKind; detail: string }[] = [];
      if (fin.waitingUser) {
        interventions.push({ kind: "waiting_user", detail: `${live.engine} requested user input or approval` });
      }
      if (outcome !== "success") {
        interventions.push({
          kind: "execution_failed",
          detail: fin.timedOut
            ? `execution timed out after ${executionTimeoutMs}ms`
            : fin.errorDetail ?? `process exited with ${fin.code ?? fin.signal ?? "unknown"}`,
        });
      }

      return {
        outcome,
        usage,
        engine: live.engine,
        hasReply: fin.hasReply,
        computerId: live.computerId,
        ...(observedModel ? { model: observedModel } : {}),
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
        ...(vendorTokens !== undefined ? { vendorTokens } : {}),
        nativeDeliveryVerified,
        ...(interventions.length > 0 ? { interventions } : {}),
      };
    },

    async generateTurnEndBrief({ sessionId, engine, workspaceDir, prompt }) {
      if (engine !== "codex") return null;
      const startedAt = Date.now();
      const effectiveCodexHome = codexHomeBySession.get(sessionId) ?? codexHome;
      const spawnEnv: NodeJS.ProcessEnv = isolateCodexHome ? { ...env, CODEX_HOME: effectiveCodexHome } : env;
      let priorVendorUsage: Usage = { ...ZERO_USAGE };
      try {
        const existingRollout = findCodexRolloutFile(sessionId, effectiveCodexHome, startedAt);
        if (existingRollout) priorVendorUsage = (await readCodexRolloutUsage(existingRollout)).usage;
      } catch { /* ignore */ }

      const effort = options.codexReasoningEffort ?? "low";
      const args = [
        "exec", "resume",
        "--json",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "-c", `model_reasoning_effort="${effort}"`,
        "-c", 'approval_policy="never"',
        "-c", 'sandbox_mode="read-only"',
        ...(options.codexModel ? ["-m", options.codexModel] : []),
        sessionId,
        prompt,
      ];

      const streamUsage = createEngineStreamUsage("codex");
      const assistantChunks: string[] = [];
      const fin = await new Promise<{ code: number | null; usage: Usage | null }>(resolve => {
        const child = spawn(codexBin, args, { cwd: workspaceDir, env: spawnEnv, stdio: ["ignore", "pipe", "pipe"] });
        let lineBuf = "";
        const timer = setTimeout(() => { try { child.kill("SIGTERM"); } catch { /* ignore */ } }, Math.min(120_000, executionTimeoutMs));
        const onLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          try {
            const rec = JSON.parse(trimmed) as Record<string, unknown>;
            streamUsage.observe(rec);
            if (rec.type === "item.completed" && rec.item && typeof rec.item === "object") {
              const item = rec.item as Record<string, unknown>;
              if ((item.type === "agent_message" || item.type === "message") && typeof item.text === "string" && item.text.trim()) {
                assistantChunks.push(item.text.trim());
              }
            }
          } catch { /* ignore non-json line */ }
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
      let postVendorReport: NativeUsageReport | null = null;
      const rollout = findCodexRolloutFile(sessionId, effectiveCodexHome, finishedAt);
      if (rollout) {
        try { postVendorReport = await readCodexRolloutUsage(rollout); } catch { /* ignore */ }
      }
      const turnVendorUsage = postVendorReport ? subtractUsage(postVendorReport.usage, priorVendorUsage) : null;
      let streamTurnUsage: Usage | null = fin.usage;
      if (fin.usage) {
        const priorCum = codexCumulativeStreamUsage.get(sessionId);
        const rawTotal = (u: Usage) => u.input + u.cacheRead + u.cacheWrite + u.output;
        if (priorCum && rawTotal(fin.usage) >= rawTotal(priorCum)) {
          streamTurnUsage = subtractUsage(fin.usage, priorCum);
          codexCumulativeStreamUsage.set(sessionId, fin.usage);
        } else {
          codexCumulativeStreamUsage.set(sessionId, fin.usage);
        }
      }
      const usage = streamTurnUsage ?? turnVendorUsage ?? ZERO_USAGE;
      const vendorTokens = turnVendorUsage ? weightedTokens(turnVendorUsage) : undefined;
      const briefText = assistantChunks.at(-1)?.trim() ?? "";
      if (fin.code !== 0 || !briefText) return null;
      return { briefText, usage, ...(vendorTokens !== undefined ? { vendorTokens } : {}) };
    },
  };
}
