import { createBenchIsolation } from "./isolation.js";
import { formatProvenanceBannerV2, provenanceDispatchId } from "../portable/contracts-v2.js";
import { isDeepStrictEqual } from "node:util";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DeliveryOutcome, DeliveryTarget, DispatchAction } from "../dispatch.js";
import { readNativeSession, readNativeSessionCard } from "../native/index.js";
import { tokens as weightedTokens } from "../scheduler/kernel.js";
import type { SchedulerEngineId, Usage } from "../scheduler/types.js";
import { defaultTestRegistryPath, registerTestSessions } from "../test-registry.js";
import { createEngineStreamUsage, readClaudeTranscriptUsage, readCodexRolloutUsage, type NativeUsageReport, type EngineRunUsage } from "../usage/index.js";
import type { BenchRawUsage, ExecutionOutcome, HumanInterventionKind } from "./artifacts.js";
import type { BenchEngineAdapter, BenchExecution } from "./runner.js";
import type { BenchMode, BenchTask } from "./tasks.js";

export type RealBenchEngineId = "cc" | "codex";

export class BenchAdapterCleanupError extends Error {
  readonly protectedWorkspaces: readonly string[];
  constructor(message: string, protectedWorkspaces: readonly string[] = []) {
    super(message);
    this.name = "BenchAdapterCleanupError";
    this.protectedWorkspaces = protectedWorkspaces;
  }
}

type TrackedProcess = {
  child: ChildProcess;
  workspaceDir: string;
  isolatedHome: string | null;
  started: boolean;
  exited: boolean;
  done: Promise<unknown>;
  exitedPromise: Promise<void>;
  markExited: () => void;
};

async function terminateTrackedProcess(
  procEntry: TrackedProcess,
  errorsOut?: Error[],
  termGraceMs = 1_500,
  killWaitMs = 1_500,
): Promise<boolean> {
  if (procEntry.exited) return true;
  const sendSignal = (sig: NodeJS.Signals) => {
    if (procEntry.exited) return;
    try {
      procEntry.child.kill(sig);
    } catch (err) {
      errorsOut?.push(err instanceof Error ? err : new Error(String(err)));
    }
  };
  sendSignal("SIGTERM");
  let t1: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    procEntry.exitedPromise,
    new Promise<void>(resolve => { t1 = setTimeout(resolve, termGraceMs); }),
  ]);
  if (t1) clearTimeout(t1);
  if (!procEntry.exited) {
    sendSignal("SIGKILL");
    let t2: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      procEntry.exitedPromise,
      new Promise<void>(resolve => { t2 = setTimeout(resolve, killWaitMs); }),
    ]);
    if (t2) clearTimeout(t2);
  }
  return procEntry.exited;
}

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
  /** Retained for compatibility. All benchmark runs isolate both engine directories. */
  accountScope?: string | null;
  isolateCodexHome?: boolean;
  testRegistryPath?: string | null;
  deliveryTimeoutMs?: number;
  executionTimeoutMs?: number;
  terminateGraceMs?: number;
  streamDrainGraceMs?: number;
  spawn?: typeof spawn;
  env?: NodeJS.ProcessEnv;
};

type MarkerScope = {
  operationId?: string; matterId?: string; matterRevision?: number; label?: string;
  expectedBanner?: string; offsets?: ReadonlyMap<string, number>; startedAt?: number;
};

type LiveRun = {
  marker: MarkerScope;
  dispatchId: string;
  engine: RealBenchEngineId;
  action: DispatchAction;
  workspaceDir: string;
  computerId: string;
  startedAt: number;
  sessionId: string;
  effectiveCodexHome: string;
  priorReport: NativeUsageReport | null;
  priorBaseline?: CodexBaseline;
  claudeDir: string;
  directoryKey: string;
  child: ChildProcess;
  done: Promise<TurnCounters & {
    code: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    stderr: string;
    waitingUser: boolean;
    hasReply: boolean;
    errorDetail: string | null;
  }>;
};

const ZERO_USAGE: Usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

function rawUsage(engine: RealBenchEngineId, ledger: Usage | null, vendor: Usage | null): BenchRawUsage {
  const normalize = (usage: Usage | null): BenchRawUsage["ledger"] => usage && ({
    uncachedInput: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output,
    reasoningIncludedInOutput: true,
    dedupStrategy: engine === "codex" ? "cumulative_thread_delta" : "message_or_turn_delta",
  });
  return { engine, ledger: normalize(ledger), vendor: normalize(vendor) };
}

function subtractUsage(post: Usage, pre: Usage): Usage {
  return {
    input: Math.max(0, post.input - pre.input),
    cacheRead: Math.max(0, post.cacheRead - pre.cacheRead),
    cacheWrite: Math.max(0, post.cacheWrite - pre.cacheWrite),
    output: Math.max(0, post.output - pre.output),
  };
}
type TurnCounters = Omit<EngineRunUsage, "nativeSessionId">;
type CodexBaseline = { total: Usage; credit: number; compacted?: true; needsSample?: true };
function lineage(report: NativeUsageReport | null) {
  if (!report?.currentThreadUsage || report.currentThreadUsageIncomplete) return null;
  return { total: report.currentThreadUsage, resets: report.rollbackCount ?? 0, unknown: report.unverifiedRollbackCount ?? 0 };
}

// Codex input is inclusive of cache reads. A late cache classification may
// change earlier charges, but cannot create raw input on the current turn.
function countersDecreased(current: Usage, base: Usage, reported?: Partial<Usage>): boolean {
  const fields = reported ?? { ...current, input: current.input + current.cacheRead };
  return (fields.input !== undefined && fields.input < base.input + base.cacheRead) ||
    (fields.cacheRead !== undefined && fields.cacheRead < base.cacheRead) ||
    (fields.cacheWrite !== undefined && fields.cacheWrite < base.cacheWrite) ||
    (fields.output !== undefined && fields.output < base.output);
}

const rawInput = (u: Usage) => u.input + u.cacheRead;

// Partial samples carry inclusive input. Never fill a missing dimension
// with zero until both input and output have actually been observed.
function reportedHighWater(...samples: (Partial<Usage> | undefined)[]) {
  const high: Partial<Usage> = {};
  for (const sample of samples) {
    if (!sample) continue;
    for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      const value = sample[key];
      if (value !== undefined) high[key] = Math.max(high[key] ?? 0, value);
    }
  }
  return high;
}

function completeBaseline(high: Partial<Usage>): CodexBaseline | undefined {
  if (high.input === undefined || high.output === undefined) return undefined;
  const cacheRead = Math.min(high.input, high.cacheRead ?? 0);
  return { total: { input: high.input - cacheRead, output: high.output, cacheRead,
    cacheWrite: high.cacheWrite ?? 0 }, credit: 0 };
}

function fileCounters(report: NativeUsageReport | null) {
  const total = report?.currentThreadUsage;
  return report?.reportedCounters ?? (total && !report?.currentThreadUsageIncomplete
    ? { ...total, input: rawInput(total) } : undefined);
}

function counterMax(base: Usage, current: Usage): Usage {
  const input = Math.max(rawInput(base), rawInput(current));
  const cacheRead = Math.min(input, Math.max(base.cacheRead, current.cacheRead));
  return { input: input - cacheRead, cacheRead, cacheWrite: Math.max(base.cacheWrite, current.cacheWrite),
    output: Math.max(base.output, current.output) };
}

function codexDelta(current: Usage, prior: CodexBaseline) {
  const base = prior.total;
  const total = counterMax(base, current);
  const { cacheRead } = total;
  const added = rawInput(total) - rawInput(base);
  const cached = Math.min(added, cacheRead - base.cacheRead);
  const usage = { input: added - cached, cacheRead: cached, cacheWrite: total.cacheWrite - base.cacheWrite,
    output: total.output - base.output };
  const correction = prior.credit > 0 || cacheRead - base.cacheRead > added;
  const net = correction ? weightedTokens(total) - weightedTokens(base) - prior.credit : weightedTokens(usage);
  return { baseline: { total, credit: Math.max(0, -net) }, usage,
    ...(correction ? { netTokens: Math.max(0, net), usageIncomplete: true as const } : {}) };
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

export function verifyDispatchMarkerInFiles(files: readonly string[], dispatchId: string, scope: string | MarkerScope = {}): boolean {
  const opts = typeof scope === "string" ? { label: scope } : scope;
  let expected = opts.expectedBanner;
  if (opts.matterId !== undefined || opts.operationId !== undefined || opts.matterRevision !== undefined) {
    if (!opts.matterId || !opts.operationId || !opts.matterRevision) return false;
    expected = formatProvenanceBannerV2({ dispatchId, matterId: opts.matterId, matterRevision: opts.matterRevision,
      operationId: opts.operationId, label: opts.label });
  }
  for (const file of files) {
    let text: string;
    const offset = opts.offsets?.get(file);
    try { text = fs.readFileSync(file).subarray(offset ?? 0).toString("utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (offset === undefined && opts.startedAt !== undefined) {
        const stamp = typeof row?.timestamp === "number" ? row.timestamp : Date.parse(row?.timestamp);
        if (!Number.isFinite(stamp) || stamp < opts.startedAt) continue;
      }
      const message = row?.type === "user" && !row.isMeta && !row.isSidechain && !row.isCompactSummary &&
        !row.isVisibleInTranscriptOnly && (row.origin?.kind ?? row.turnOrigin ?? "human") === "human" ? row.message :
        row?.type === "response_item" && row.payload?.type === "message" ? row.payload : null;
      const content = message?.role === "user" ? message.content :
        row?.type === "event_msg" && row.payload?.type === "user_message" ? row.payload.message : null;
      if (Array.isArray(content) && content.some(part => part?.type === "tool_result")) continue;
      const body = Array.isArray(content) ? content[0] : content;
      const prompt = typeof body === "string" ? body :
        body?.type === "text" || body?.type === "input_text" ? body.text : null;
      if (typeof prompt !== "string") continue;
      const header = prompt.trimStart().split(/\r?\n/, 1)[0]!;
      if ((expected === undefined || header === expected) &&
          provenanceDispatchId(header, opts.label ? [opts.label.trim()] : []) === dispatchId) return true;
    }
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

export function prepareIsolatedCodexHome(
  sourceCodexHome: string,
  prefix: string,
  onCreated?: (dir: string) => void,
  copyFile: (src: string, dst: string) => void = fs.copyFileSync,
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexting-${prefix}-`));
  onCreated?.(dir);
  try {
    fs.chmodSync(dir, 0o700);
    fs.mkdirSync(path.join(dir, "sessions"), { recursive: true, mode: 0o700 });
    for (const name of ["auth.json", "config.toml"]) {
      const src = path.join(sourceCodexHome, name);
      if (fs.existsSync(src)) {
        const dst = path.join(dir, name);
        copyFile(src, dst);
        try { fs.chmodSync(dst, 0o600); } catch { /* ignore */ }
      }
    }
    return dir;
  } catch (err) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* leave for adapter cleanup */ }
    throw err;
  }
}

function prepareIsolatedClaudeConfig(options: RealBenchAdapterOptions, dir: string) {
  const env = options.env ?? process.env;
  const source = options.claudeConfigDir ?? env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
  fs.chmodSync(dir, 0o700);
  for (const name of [".credentials.json", "settings.json"]) {
    const file = path.join(source, name);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const dest = path.join(dir, name);
    fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(dest, 0o600);
  }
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
  options: RealBenchAdapterOptions = {},
): boolean {
  const env = options.env ?? process.env;
  if (engine === "codex") {
    const bin = options.codexBin ?? env.HARNESS_CODEX_BIN ?? "codex";
    try {
      const out = execFileSync(bin, ["login", "status"], { env, encoding: "utf8", timeout: 8_000, stdio: ["ignore", "pipe", "pipe"] });
      return /logged in/i.test(out);
    } catch {
      return Boolean(env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim());
    }
  }
  const bin = options.claudeBin ?? env.HARNESS_CLAUDE_BIN ?? "claude";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexting-bench-probe-"));
  try {
    try { prepareIsolatedClaudeConfig(options, dir); } catch { return false; }
    const out = execFileSync(bin, ["auth", "status"], {
      env: { ...env, CLAUDE_CONFIG_DIR: dir }, encoding: "utf8", timeout: 8_000, stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(out) as { loggedIn?: unknown };
    return parsed.loggedIn === true;
  } catch {
    return Boolean(env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || env.CLAUDE_CODE_OAUTH_TOKEN?.trim());
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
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
export type DirectoryAccess = Readonly<{
  mode: BenchMode; replicaGroup: string; taskId: string; accountScope: string | null;
  codexHome: string; claudeConfigDir: string; access: "launch" | "read" | "brief";
}>;

export function createRealBenchAdapter(options: RealBenchAdapterOptions = {}): BenchEngineAdapter & {
  getDirectoryAudit(): readonly DirectoryAccess[]; cleanup(): Promise<void>;
} {
  const env = options.env ?? process.env;
  const engines: readonly RealBenchEngineId[] = options.engines && options.engines.length > 0 ? options.engines : ["codex", "cc"];
  const computerId = options.computerId ?? os.hostname();
  const claudeBin = options.claudeBin ?? env.HARNESS_CLAUDE_BIN ?? "claude";
  const codexBin = options.codexBin ?? env.HARNESS_CODEX_BIN ?? "codex";

  const codexHome = options.codexHome ?? env.CODEX_HOME ?? path.join(os.homedir(), ".codex");

  const testRegistryPath = options.testRegistryPath === undefined ? defaultTestRegistryPath(env) : options.testRegistryPath;
  const deliveryTimeoutMs = options.deliveryTimeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
  const executionTimeoutMs = options.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
  const terminateGraceMs = options.terminateGraceMs ?? 1_500;
  const streamDrainGraceMs = options.streamDrainGraceMs ?? 250;
  const spawnProcess = options.spawn ?? spawn;
  const defaultScope = options.accountScope ?? null;
  const liveRuns = new Map<string, LiveRun>();
  // `codex exec resume --json` emits the thread's cumulative usage in `turn.completed.usage`;
  // track the last cumulative stream total per Codex session so resumed turns book only their own delta.
  const codexBaselines = new Map<string, { baseline?: CodexBaseline; partial?: Partial<Usage>; report: ReturnType<typeof lineage> }>();
  function resumeBaseline(sessionId: string, before: NativeUsageReport | null): CodexBaseline | undefined {
    const cached = codexBaselines.get(sessionId);
    const report = lineage(before);
    if (cached?.partial) return completeBaseline(reportedHighWater(cached.partial, fileCounters(before)));
    // Retain stream-only progress and cache credit only while the rollout
    // still matches the checkpoint observed at the end of our last turn.
    if (!report) {
      // Partial pre-reads cannot establish a reset epoch. Their known
      // counters still precede this turn and must not be billed again.
      return cached?.baseline && before?.currentThreadUsage
        ? codexDelta(before.currentThreadUsage, cached.baseline).baseline : cached?.baseline;
    }
    if (isDeepStrictEqual(cached?.report, report)) return cached?.baseline;
    if (cached?.baseline && cached.report &&
        (report.resets < cached.report.resets || report.unknown < cached.report.unknown))
      return { ...codexDelta(report.total, cached.baseline).baseline, compacted: true };
    // Rollout writes can arrive between turns as well as during execution.
    // With no earlier file fingerprint the first reset counts are historical.
    if (cached?.baseline && (!cached.report || (report.resets === cached.report.resets &&
        report.unknown === cached.report.unknown && !countersDecreased(report.total, cached.report.total, before?.reportedCounters))))
      return codexDelta(report.total, cached.baseline).baseline;
    return { total: report.total, credit: 0 };
  }
  function turnUsage(sessionId: string, codex: boolean, fresh: boolean,
    fin: TurnCounters, before: NativeUsageReport | null,
    after: NativeUsageReport | null, previous?: CodexBaseline) {
    const unknown = { usage: null, usageIncomplete: true as const };
    if (fin.sessionConflict) return unknown;
    // A previously seen rollout reappearing after a missed pre-read is
    // not new evidence. Preserve the newer stream anchor across this gap.
    const priorLineage = lineage(before);
    const report = codex && lineage(after);
    if (report && !priorLineage && isDeepStrictEqual(report, codexBaselines.get(sessionId)?.report))
      after = null;
    // A rollout can rewrite its last record in place. Its current totals
    // still advance the baseline, independently of vendor verification.
    const appended = !!after && after.turns > (before?.turns ?? 0);
    const changed = codex && after?.currentThreadUsage &&
      !isDeepStrictEqual(after.currentThreadUsage, before?.currentThreadUsage);
    const vendor = appended || changed ? after : null;
    const hasBaseline = fresh || (codex ? !!priorLineage :
      !!before && before.turns > 0 && !before.usageIncomplete);
    const verified = appended && vendor && hasBaseline && !vendor.usageIncomplete && !before?.usageIncomplete;
    const prior = before?.usage ?? ZERO_USAGE;
    const vendorDelta = vendor && (codex || hasBaseline) ? (codex ? codexDelta(vendor.usage, { total: prior, credit: 0 }).usage
      : subtractUsage(vendor.usage, prior)) : null;
    const fallback = vendor && (!fin.usage || (verified && fin.usageIncomplete));
    const incomplete = !verified && (!fin.usage || fin.usageIncomplete);
    // A catch-up write spans prior turns if the stream has already passed
    // the pre-read. It cannot verify the vendor cost of this turn alone.
    const aligned = !codex || fresh || isDeepStrictEqual(previous?.total, before?.currentThreadUsage);
    const metadata = { ...(incomplete ? { usageIncomplete: true as const } : {}),
      ...(aligned && verified && vendorDelta ? { vendorDelta, vendorTokens: weightedTokens(vendorDelta) } : {}) };
    if (!codex) return { usage: fallback && hasBaseline ? vendorDelta : fin.usage, ...metadata };
    const current = after?.currentThreadUsage;

    // Retain the report fingerprint even after invalidating the counters:
    // an unchanged rollout cannot restore a pre-rollback baseline.
    const save = (baseline?: CodexBaseline, partial?: Partial<Usage>) => codexBaselines.set(sessionId, {
      baseline, partial, report: lineage(after) ?? lineage(before) ?? codexBaselines.get(sessionId)?.report ?? null,
    });
    const fields = fin.reportedCounters;
    const knownTotals = fields?.input !== undefined && fields.output !== undefined;
    const streamAnchor = !fin.usageIncomplete || knownTotals ? fin.usage : null;
    if (!previous) {
      // A resumed thread's cumulative counters include unknown prior work.
      // An old rollout can reappear during the run, after the pre-read
      // missed it. Only a changed lineage can supersede the complete stream.
      const advanced = vendor && (vendor.currentThreadUsageIncomplete ||
        !isDeepStrictEqual(lineage(vendor), codexBaselines.get(sessionId)?.report));
      // With no pre-read, reset counts describe the whole file. They
      // cannot date a reset to this turn or displace a newer stream.
      const stream = fields ?? (streamAnchor ? { ...streamAnchor, input: rawInput(streamAnchor) } : undefined);
      const high = fin.counterRollback ? reportedHighWater(stream) : reportedHighWater(
        codexBaselines.get(sessionId)?.partial, fileCounters(before), stream, advanced ? fileCounters(vendor) : undefined);
      const baseline = completeBaseline(high);
      save(baseline, !baseline && Object.keys(high).length ? high : undefined);
      return unknown;
    }
    const checkpoint = priorLineage ?? codexBaselines.get(sessionId)?.report;
    const knownHistory = fresh || !!checkpoint;
    const unknownReset = knownHistory && (after?.unverifiedRollbackCount ?? 0) > (checkpoint?.unknown ?? 0);
    // Losing records during compaction does not establish a new counter epoch.
    const compacted = previous.compacted || (current && checkpoint &&
      ((after?.rollbackCount ?? 0) < checkpoint.resets || (after?.unverifiedRollbackCount ?? 0) < checkpoint.unknown));
    const crossedRollback = unknownReset || (knownHistory && (after?.rollbackCount ?? 0) > (checkpoint?.resets ?? 0));
    const rolloutReset = current && (crossedRollback || (!compacted && priorLineage &&
      countersDecreased(current, priorLineage.total, after?.reportedCounters)));
    const base = previous.total;
    if (!rolloutReset && fin.partialRollback) {
      // A lagging dimension cannot erase a higher observation. If no new
      // rollout is available the next full sample must first re-anchor us.
      const high = fin.usage ? counterMax(base, fin.usage) : base;
      const anchor = codexDelta(current ? counterMax(high, current) : high, previous).baseline;
      save(vendor && !vendor.currentThreadUsageIncomplete ? anchor : { ...anchor, needsSample: true });
      return unknown;
    }
    if (rolloutReset || (fin.counterRollback && !compacted)) {
      const newLineage = knownHistory && !unknownReset && (after?.rollbackCount ?? 0) > (checkpoint?.resets ?? 0);
      const verifiedReset = newLineage && isDeepStrictEqual(priorLineage?.total ?? ZERO_USAGE, base);
      // Merge only within the new lineage. A lagging rollout cannot
      // establish this turn's cost, even if the reset itself is trusted.
      if (newLineage && current && fin.usage) {
        const highWater = counterMax(current, fin.usage);
        save({ total: highWater, credit: 0 });
        if (!isDeepStrictEqual(current, highWater)) return unknown;
      } else {
        // Missing stream counters are unknown, never a zero-valued baseline.
        const anchor = (rolloutReset || fallback || verified) && !after?.currentThreadUsageIncomplete ? current : streamAnchor;
        save(anchor ? { total: anchor, credit: 0 } : undefined);
      }
      return verifiedReset && verified && vendorDelta ? { usage: vendorDelta, ...metadata } : unknown;
    }
    // Only explicitly reported stream fields can signal a reset (checked
    // above by the stream reader). Missing fields retain their high water.
    const missingCache = fields && ((base.cacheRead > 0 && fields.cacheRead === undefined) ||
      (base.cacheWrite > 0 && fields.cacheWrite === undefined));
    const stream = fin.usage;
    const file = vendor && current;
    const observed = file && stream ? counterMax(file, stream) : file ?? stream;
    if (!observed) {
      // Even a silent turn may have completed the prior partial baseline.
      save(previous);
      return unknown;
    }
    const { baseline, ...charge } = codexDelta(observed, previous);
    if (previous.needsSample) {
      save(streamAnchor || (vendor && !vendor.currentThreadUsageIncomplete) ? baseline : { ...baseline, needsSample: true });
      return unknown;
    }
    save(baseline);
    // A complete rollout may fill missing fields, but a lagging file or
    // competing full samples cannot independently verify this turn.
    const disagreement = file && (vendor.currentThreadUsageIncomplete || countersDecreased(file, base) ||
      (stream && (fin.usageIncomplete ? countersDecreased(file, stream) : !isDeepStrictEqual(file, stream))));
    // A fresh profile has no prior turns. Preserve both complete readings even
    // when equal 1x totals conceal a difference in the billed output.
    if (fresh && verified && stream && !fin.usageIncomplete && vendorDelta &&
        weightedTokens(stream) === weightedTokens(vendorDelta) && !isDeepStrictEqual(stream, vendorDelta)) {
      return { usage: stream, ...metadata, usageIncomplete: true as const };
    }
    if (compacted || disagreement || missingCache) {
      return isDeepStrictEqual(baseline.total, base) ? unknown : { ...charge, usageIncomplete: true as const };
    }
    return { ...charge, ...metadata };
  }

  const createdIsolatedHomes = new Set<string>();
  const activeProcesses = new Set<TrackedProcess>();
  const taintedWorkspaces = new Set<string>();
  const taintedSessions = new Set<string>();
  const activeWorkspaces = new Map<string, number>();
  const activeTargetSessions = new Map<string, number>();

  const retainWorkspace = (dir: string) => {
    const keys = workspaceKeysFor(dir);
    for (const k of keys) activeWorkspaces.set(k, (activeWorkspaces.get(k) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const k of keys) {
        const next = (activeWorkspaces.get(k) ?? 1) - 1;
        if (next <= 0) activeWorkspaces.delete(k);
        else activeWorkspaces.set(k, next);
      }
    };
  };
  const retainTargetSession = (sid: string | null | undefined) => {
    const clean = sid?.trim();
    if (!clean) return () => {};
    activeTargetSessions.set(clean, (activeTargetSessions.get(clean) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (activeTargetSessions.get(clean) ?? 1) - 1;
      if (next <= 0) activeTargetSessions.delete(clean);
      else activeTargetSessions.set(clean, next);
    };
  };
  const workspaceKeysFor = (dir: string): string[] => {
    const keys = new Set<string>([path.resolve(dir)]);
    try { keys.add(fs.realpathSync.native(dir)); } catch { /* ignore */ }
    return [...keys];
  };
  const markWorkspaceTainted = (dir: string) => {
    for (const k of workspaceKeysFor(dir)) taintedWorkspaces.add(k);
  };
  const isWorkspaceBlocked = (dir: string): boolean => {
    const keys = workspaceKeysFor(dir);
    if (keys.some(k => taintedWorkspaces.has(k) || (activeWorkspaces.get(k) ?? 0) > 0)) return true;
    for (const proc of activeProcesses) {
      if (proc.exited) continue;
      if (workspaceKeysFor(proc.workspaceDir).some(k => keys.includes(k))) return true;
    }
    return false;
  };
  const isSessionBlocked = (sessionId: string | null | undefined): boolean => {
    const clean = sessionId?.trim();
    if (!clean) return false;
    if (taintedSessions.has(clean)) return true;
    if ((activeTargetSessions.get(clean) ?? 0) > 0) return true;
    for (const run of liveRuns.values()) {
      if (run.sessionId !== clean) continue;
      for (const proc of activeProcesses) {
        if (!proc.exited && proc.child === run.child) return true;
      }
    }
    return false;
  };

  const trackChildProcess = (child: ChildProcess, workspaceDir: string, isolatedHome: string | null): TrackedProcess => {
    let markExited!: () => void;
    const exitedPromise = new Promise<void>(resolve => { markExited = resolve; });
    const entry: TrackedProcess = {
      child,
      workspaceDir,
      isolatedHome,
      started: false,
      exited: false,
      done: exitedPromise,
      exitedPromise,
      markExited: () => {
        if (entry.exited) return;
        entry.exited = true;
        activeProcesses.delete(entry);
        markExited();
      },
    };
    activeProcesses.add(entry);
    child.once("spawn", () => { entry.started = true; });
    child.once("exit", () => { entry.markExited(); });
    child.once("close", () => { entry.markExited(); });
    return entry;
  };

  const { homes, sessions, scope } = createBenchIsolation(options);
  const audit: DirectoryAccess[] = [];
  function directories(mode: BenchMode, task: BenchTask, workspaceDir: string, access: DirectoryAccess["access"]) {
    const { key, replicaGroup, accountScope } = scope(mode, task, workspaceDir);
    let pair = homes.get(key);
    if (!pair) {
      if (access !== "launch") throw new Error("unknown_bench_scope");
      const prefix = mode === "fresh" ? "codex-fresh-" + task.id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32)
        : mode === "forced_legacy_resume" ? "codex-forced-legacy" : "codex-next";
      const codex = prepareIsolatedCodexHome(codexHome, prefix, dir => createdIsolatedHomes.add(dir));
      const claude = fs.mkdtempSync(path.join(os.tmpdir(), "nexting-bench-cc-"));
      createdIsolatedHomes.add(claude);
      if (engines.includes("cc")) prepareIsolatedClaudeConfig(options, claude);
      pair = { codexHome: codex, claudeConfigDir: claude };
      homes.set(key, pair);
    }
    audit.push(Object.freeze({ mode, taskId: task.id, replicaGroup, accountScope, ...pair, access }));
    return { key, ...pair };
  }
  const sessionKey = (scopeKey: string, engine: string, sid: string) => JSON.stringify([scopeKey, engine, sid]);

  const register = (additions: { roots?: string[]; sessionIds?: string[] }) => {
    if (testRegistryPath) registerTestSessions(testRegistryPath, additions);
  };

  const name = engines.length === 1 ? engines[0]! : `real(${engines.join("+")})`;

  return {
    name,
    engines,
    computerId,
    createsNativeSessions: true,
    accountScope: defaultScope,
    getDirectoryAudit: () => Object.freeze([...audit]),

    async deliver(target: DeliveryTarget & { mode: BenchMode; task: BenchTask; workspaceDir?: string }): Promise<DeliveryOutcome> {
      if (target.computerId !== null && target.computerId !== computerId) {
        return { status: "target_unavailable", detail: "target computer differs from the local adapter" };
      }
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
      if (isWorkspaceBlocked(workspaceDir)) {
        return { status: "target_unavailable", detail: `workspace ${workspaceDir} still has an active or unexited timed-out process` };
      }
      if (isSessionBlocked(target.sessionId)) {
        return { status: "target_unavailable", detail: `session ${target.sessionId} still has an active or unexited timed-out process` };
      }
      const releaseWorkspace = retainWorkspace(workspaceDir);
      const releaseTargetSession = retainTargetSession(target.sessionId);
      let procTracked = false;
      const boundSessionRetainers = new Set<string>();
      const ackedSessionReleases: Array<() => void> = [];
      let childExited = false;
      const cleanupPreTrack = () => {
        if (procTracked) return;
        releaseWorkspace();
        releaseTargetSession();
        for (const rel of ackedSessionReleases.splice(0)) rel();
      };
      const startedAt = Date.now();
      let cmd!: ReturnType<typeof buildEngineCommand>;
      let child!: ChildProcess;
      const offsets = new Map<string, number>();
      let priorReport: NativeUsageReport | null = null;
      const directoryKey = scope(target.mode, target.task, workspaceDir).key;
      if (target.action !== "open_new" && (!target.sessionId ||
        !sessions.has(sessionKey(directoryKey, engine, target.sessionId)))) {
        cleanupPreTrack();
        return { status: "target_unavailable", detail: "session outside benchmark scope" };
      }
      let dirs: ReturnType<typeof directories>;
      try { dirs = directories(target.mode, target.task, workspaceDir, "launch"); }
      catch (err) { cleanupPreTrack(); throw err; }
      const { codexHome: effectiveCodexHome, claudeConfigDir } = dirs;
      const spawnEnv = { ...env, CODEX_HOME: effectiveCodexHome, CLAUDE_CONFIG_DIR: claudeConfigDir };
      if (target.action !== "open_new" && target.sessionId) {
        try {
          if (engine === "codex") {
            const existingRollout = findCodexRolloutFile(target.sessionId, effectiveCodexHome, startedAt);
            if (existingRollout) offsets.set(existingRollout, fs.statSync(existingRollout).size);
            if (existingRollout) priorReport = await readCodexRolloutUsage(existingRollout);
          } else {
            const existingFiles = findClaudeTranscriptFiles(workspaceDir, target.sessionId, claudeConfigDir);
            for (const file of existingFiles) offsets.set(file, fs.statSync(file).size);
            if (existingFiles.length > 0) priorReport = await readClaudeTranscriptUsage(existingFiles);
          }
        } catch { /* A resumed turn without a vendor baseline cannot verify historical deltas. */ }
      }

      try {
        register({ roots: [workspaceDir] });
        const bin = engine === "codex" ? codexBin : claudeBin;
        const model = engine === "codex" ? options.codexModel : options.claudeModel;
        cmd = buildEngineCommand(engine, {
          bin,
          action: target.action,
          sessionId: target.sessionId,
          workspaceDir,
          decoratedPrompt: target.decoratedPrompt,
          model,
          codexReasoningEffort: options.codexReasoningEffort,
        });
        child = spawnProcess(cmd.bin, cmd.args, { cwd: workspaceDir, env: spawnEnv, stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        cleanupPreTrack();
        return { status: "target_unavailable", detail: err instanceof Error ? err.message : String(err) };
      }
      let procEntry!: TrackedProcess;
      const priorBaseline = engine !== "codex" ? undefined : target.action === "open_new"
        ? { total: ZERO_USAGE, credit: 0 } : resumeBaseline(sessionKey(directoryKey, engine, target.sessionId!), priorReport);
      const streamUsage = createEngineStreamUsage(engine, priorBaseline?.total);
      let stderr = "";
      let waitingUser = false;
      let errorDetail: string | null = null;
      let registeredSid: string | null = target.sessionId;
      let registrationFailed = false;
      let resolvedDelivery = false;
      let deliveryTimedOut = false;
      let resolveDelivery!: (outcome: DeliveryOutcome) => void;
      const deliveryPromise = new Promise<DeliveryOutcome>(resolve => { resolveDelivery = resolve; });

      const settleDelivery = (outcome: DeliveryOutcome) => {
        if (resolvedDelivery) return;
        resolvedDelivery = true;
        clearTimeout(deliveryTimer);
        resolveDelivery(outcome);
      };

      const deliveryTimer = setTimeout(() => {
        deliveryTimedOut = true;
        void terminateTrackedProcess(procEntry, undefined, terminateGraceMs, terminateGraceMs).then(exited => {
          if (!exited) {
            unexitedTimeout = true;
            markWorkspaceTainted(workspaceDir);
            if (target.sessionId) taintedSessions.add(target.sessionId);
            if (registeredSid) taintedSessions.add(registeredSid);
          }
          const detail = `no native session ack within ${deliveryTimeoutMs}ms${exited ? "" : " and child did not exit"}`;
          settleDelivery({ status: "delivery_uncertain", detail });
        });
      }, deliveryTimeoutMs);

      let execTimedOut = false;
      let unexitedTimeout = false;
      let lineBuf = "";
      let hasReply = false;
      let liveRegistered = false;
      const donePromiseRef: { current?: LiveRun["done"] } = {};
      const finishRef: { cancelAndFinish?: (code: number | null, signal: NodeJS.Signals | null, detail: string) => void } = {};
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
          if (registrationFailed) return;
          if (unexitedTimeout) taintedSessions.add(sid);
          if (!childExited && !boundSessionRetainers.has(sid)) {
            boundSessionRetainers.add(sid);
            ackedSessionReleases.push(retainTargetSession(sid));
          }
          if (engine === "codex" && resolvedDelivery && sid !== registeredSid) return;
          if (sid !== registeredSid) {
            try {
              register({ sessionIds: [sid] });
              registeredSid = sid;
            } catch (err) {
              registrationFailed = true;
              const regErr = `test registry update failed: ${err instanceof Error ? err.message : String(err)}`;
              if (!errorDetail) errorDetail = regErr;
              if (!resolvedDelivery && !deliveryTimedOut) {
                void terminateTrackedProcess(procEntry, undefined, terminateGraceMs, terminateGraceMs).then(exited => {
                  if (!exited) {
                    unexitedTimeout = true;
                    markWorkspaceTainted(workspaceDir);
                    taintedSessions.add(sid);
                    if (target.sessionId) taintedSessions.add(target.sessionId);
                  }
                  settleDelivery({ status: "delivery_uncertain", detail: regErr });
                  finishRef.cancelAndFinish?.(child.exitCode, child.signalCode, regErr);
                });
              }
              return;
            }
          }
          if (!resolvedDelivery && !deliveryTimedOut && !registrationFailed) {
            if (target.action !== "open_new" && target.sessionId && sid !== target.sessionId) {
              void terminateTrackedProcess(procEntry, undefined, terminateGraceMs, terminateGraceMs);
              settleDelivery({ status: "delivery_uncertain", detail: `resume returned session ${sid} instead of ${target.sessionId}` });
              return;
            }
            if (!liveRegistered && donePromiseRef.current) {
              liveRegistered = true;
              sessions.add(sessionKey(directoryKey, engine, sid));
              liveRuns.set(target.dispatchId, {
                marker: { expectedBanner: target.decoratedPrompt.split(/\r?\n/, 1)[0], offsets, startedAt },
                dispatchId: target.dispatchId,
                engine,
                action: target.action,
                workspaceDir,
                computerId,
                startedAt,
                sessionId: sid,
                effectiveCodexHome, claudeDir: claudeConfigDir, directoryKey,
                priorReport, priorBaseline,
                child,
                done: donePromiseRef.current,
              });
            }
            settleDelivery({
              status: "delivered",
              sessionId: sid,
              computerId,
              deliveryId: `native-${engine}-${target.dispatchId}`,
            });
          }
        }
      };

      const done = new Promise<LiveRun["done"] extends Promise<infer T> ? T : never>(resolve => {
        let settled = false;
        let execTimer: ReturnType<typeof setTimeout> | undefined;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(deliveryTimer);
          if (execTimer) clearTimeout(execTimer);
          if (drainTimer) clearTimeout(drainTimer);
          if (lineBuf) { handleCompleteLine(lineBuf); lineBuf = ""; }
          const parsed = streamUsage.result();
          if (parsed.nativeSessionId && parsed.nativeSessionId !== registeredSid) {
            registeredSid = parsed.nativeSessionId;
            try {
              register({ sessionIds: [parsed.nativeSessionId] });
            } catch (err) {
              const regErr = `test registry update failed: ${err instanceof Error ? err.message : String(err)}`;
              if (!errorDetail) errorDetail = regErr;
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
          resolve({
            code,
            signal,
            timedOut: execTimedOut,
            ...parsed,
            stderr,
            waitingUser,
            hasReply: hasReply && !parsed.sessionConflict,
            errorDetail: detail,
          });
        };
        finishRef.cancelAndFinish = (code, signal, detail) => {
          if (execTimer) { clearTimeout(execTimer); execTimer = undefined; }
          finish(code, signal, detail);
        };

        const schedulePostExitDrain = (code: number | null, signal: NodeJS.Signals | null, timeoutReason?: string) => {
          if (settled || drainTimer) return;
          drainTimer = setTimeout(() => {
            try { child.stdout?.destroy(); } catch { /* ignore */ }
            try { child.stderr?.destroy(); } catch { /* ignore */ }
            finish(code, signal, timeoutReason);
          }, streamDrainGraceMs);
        };

        procEntry = trackChildProcess(child, workspaceDir, engine === "codex" ? effectiveCodexHome : claudeConfigDir);
        procTracked = true;
        void procEntry.exitedPromise.then(() => {
          childExited = true;
          releaseWorkspace();
          releaseTargetSession();
          for (const rel of ackedSessionReleases.splice(0)) rel();
        });
        execTimer = setTimeout(() => {
          execTimedOut = true;
          void terminateTrackedProcess(procEntry, undefined, terminateGraceMs, terminateGraceMs).then(exited => {
            if (!exited) {
              unexitedTimeout = true;
              markWorkspaceTainted(workspaceDir);
              if (registeredSid) taintedSessions.add(registeredSid);
              if (target.sessionId) taintedSessions.add(target.sessionId);
              finish(null, null, `execution timed out after ${executionTimeoutMs}ms and child did not exit`);
            } else {
              schedulePostExitDrain(child.exitCode, child.signalCode, `execution timed out after ${executionTimeoutMs}ms`);
            }
          });
        }, executionTimeoutMs);

        child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
          lineBuf += chunk;
          const lines = lineBuf.split("\n");
          lineBuf = lines.pop() ?? "";
          for (const line of lines) handleCompleteLine(line);
        });
        child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-8_000);
        });
        child.on("error", err => {
          errorDetail = err.message;
          if (!procEntry.started && child.pid === undefined) {
            procEntry.markExited();
            finish(null, null, err.message);
          }
        });
        child.once("exit", (code, signal) => {
          if (execTimer) { clearTimeout(execTimer); execTimer = undefined; }
          procEntry.markExited();
          schedulePostExitDrain(code, signal);
        });
        child.on("close", (code, signal) => {
          procEntry.markExited();
          finish(code, signal);
        });
      });
      donePromiseRef.current = done;
      procEntry.done = Promise.allSettled([done, procEntry.exitedPromise]);

      return deliveryPromise;
    },

    async execute(input): Promise<BenchExecution> {
      const live = liveRuns.get(input.dispatchId);
      if (live && (live.directoryKey !== scope(input.mode, input.task, input.workspaceDir).key ||
        live.sessionId !== input.sessionId || live.engine !== input.engine || input.workspaceDir !== live.workspaceDir))
        throw new Error("bench_execution_scope_mismatch");
      liveRuns.delete(input.dispatchId);
      if (!live) {
        return {
          outcome: "failed",
          usage: null, usageIncomplete: true,
          interventions: [{ kind: "execution_failed", detail: `missing live execution handle for ${input.dispatchId}` }],
        };
      }

      const fin = await live.done;
      directories(input.mode, input.task, input.workspaceDir, "read");
      const usageKey = sessionKey(live.directoryKey, live.engine, live.sessionId);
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
        const files = findClaudeTranscriptFiles(live.workspaceDir, live.sessionId, live.claudeDir);
        nativeFiles = files;
        if (files.length > 0) {
          try { postVendorReport = await readClaudeTranscriptUsage(files); } catch { /* ignore */ }
          try {
            const card = await readNativeSessionCard(files[0]!, { engine: "cc", computerId: live.computerId, testRegistryPath: null });
            if (card && card.contextTokens > 0) contextTokens = card.contextTokens;
          } catch { /* ignore */ }
        }
      }

      const charge = turnUsage(usageKey, live.engine === "codex", live.action === "open_new",
        fin, live.priorReport, postVendorReport, live.priorBaseline);
      const nativeDeliveryVerified = nativeFiles.length > 0 && verifyDispatchMarkerInFiles(nativeFiles, live.dispatchId, live.marker);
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
        ...charge,
        engine: live.engine,
        hasReply: fin.hasReply,
        computerId: live.computerId,
        ...(observedModel ? { model: observedModel } : {}),
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
        rawUsage: rawUsage(live.engine, charge.usage, "vendorDelta" in charge ? charge.vendorDelta ?? null : null),
        nativeDeliveryVerified,
        ...(interventions.length > 0 ? { interventions } : {}),
      };
    },

    async generateTurnEndBrief({ mode, task, sessionId, engine, workspaceDir, prompt }) {
      if (engine !== "codex") return { executed: false, briefText: null, usage: null };
      if (isWorkspaceBlocked(workspaceDir) || isSessionBlocked(sessionId)) return null;
      const usageKey = sessionKey(scope(mode, task, workspaceDir).key, engine, sessionId);
      if (!sessions.has(usageKey)) return null;
      const { codexHome: effectiveCodexHome, claudeConfigDir } = directories(mode, task, workspaceDir, "brief");
      const spawnEnv = { ...env, CODEX_HOME: effectiveCodexHome, CLAUDE_CONFIG_DIR: claudeConfigDir };
      const releaseBriefWorkspace = retainWorkspace(workspaceDir);
      const releaseBriefSession = retainTargetSession(sessionId);
      let briefProcTracked = false;
      const releaseBrief = () => {
        releaseBriefWorkspace();
        releaseBriefSession();
      };
      const startedAt = Date.now();
      let priorReport: NativeUsageReport | null = null;
      try {
        const existingRollout = findCodexRolloutFile(sessionId, effectiveCodexHome, startedAt);
        if (existingRollout) priorReport = await readCodexRolloutUsage(existingRollout);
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

      const priorBaseline = resumeBaseline(usageKey, priorReport);
      const streamUsage = createEngineStreamUsage("codex", priorBaseline?.total);
      const assistantChunks: string[] = [];
      const fin = await new Promise<EngineRunUsage & { code: number | null; executed: boolean }>(resolve => {
          let settled = false;
          let child: ChildProcess;
          let procEntry: TrackedProcess;
          try {
            child = spawnProcess(codexBin, args, { cwd: workspaceDir, env: spawnEnv, stdio: ["ignore", "pipe", "pipe"] });
            procEntry = trackChildProcess(child, workspaceDir, effectiveCodexHome);
            briefProcTracked = true;
            void procEntry.exitedPromise.then(() => { releaseBrief(); });
          } catch (err) {
            releaseBrief();
            throw err;
          }
        let lineBuf = "";
        let timer: ReturnType<typeof setTimeout> | undefined;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        const finishBrief = (code: number | null, usage: Usage | null) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (drainTimer) clearTimeout(drainTimer);
          resolve({ code, ...streamUsage.result(), usage, executed: procEntry.started || child.pid !== undefined });
        };
        const scheduleBriefDrain = (code: number | null) => {
          if (settled || drainTimer) return;
          drainTimer = setTimeout(() => {
            try { child.stdout?.destroy(); } catch { /* ignore */ }
            try { child.stderr?.destroy(); } catch { /* ignore */ }
            if (lineBuf) { onLine(lineBuf); lineBuf = ""; }
            finishBrief(code, streamUsage.result().usage);
          }, streamDrainGraceMs);
        };
        timer = setTimeout(() => {
          void terminateTrackedProcess(procEntry, undefined, terminateGraceMs, terminateGraceMs).then(exited => {
            if (!exited) {
              markWorkspaceTainted(workspaceDir);
              taintedSessions.add(sessionId);
              finishBrief(null, null);
            } else {
              scheduleBriefDrain(child.exitCode);
            }
          });
        }, Math.min(120_000, executionTimeoutMs));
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
        child.on("error", () => {
          if (!procEntry.started && child.pid === undefined) {
            procEntry.markExited();
            finishBrief(null, null);
          }
        });
        child.once("exit", code => {
          if (timer) { clearTimeout(timer); timer = undefined; }
          procEntry.markExited();
          scheduleBriefDrain(code);
        });
        child.on("close", code => {
          procEntry.markExited();
          if (lineBuf) onLine(lineBuf);
          finishBrief(code, streamUsage.result().usage);
        });
      });

      if (!briefProcTracked) releaseBrief();
      if (!fin.executed) return { executed: false, briefText: null, usage: null };
      if (fin.sessionConflict || (fin.nativeSessionId && fin.nativeSessionId !== sessionId))
        return { briefText: null, usage: null, usageIncomplete: true };
      const finishedAt = Date.now();
      let postVendorReport: NativeUsageReport | null = null;
      const rollout = findCodexRolloutFile(sessionId, effectiveCodexHome, finishedAt);
      if (rollout) {
        try { postVendorReport = await readCodexRolloutUsage(rollout); } catch { /* ignore */ }
      }
      const briefText = fin.code === 0 ? assistantChunks.at(-1)?.trim() || null : null;
      const charge = turnUsage(usageKey, true, false, fin, priorReport, postVendorReport, priorBaseline);
      return { briefText, ...charge, rawUsage: rawUsage("codex", charge.usage, "vendorDelta" in charge ? charge.vendorDelta ?? null : null) };
    },

    async cleanup(): Promise<void> {
      const running = [...activeProcesses];
      const errors: Error[] = [];
      if (running.length > 0) {
        await Promise.all(running.map(p => terminateTrackedProcess(p, errors, terminateGraceMs, terminateGraceMs)));
      }
      const stillAlive = [...activeProcesses].filter(p => !p.exited);
      const protectedDirs = new Set<string>(stillAlive.map(p => p.isolatedHome).filter((d): d is string => Boolean(d)));
      for (const pair of homes.values()) {
        if (protectedDirs.has(pair.codexHome) || protectedDirs.has(pair.claudeConfigDir)) {
          protectedDirs.add(pair.codexHome);
          protectedDirs.add(pair.claudeConfigDir);
        }
      }
      const protectedWorkspaces = [...new Set(stillAlive.map(p => p.workspaceDir).filter(Boolean))];
      if (stillAlive.length > 0) {
        errors.push(new Error(`${stillAlive.length} child process(es) did not exit before cleanup timeout`));
      }
      for (const [id, run] of liveRuns.entries()) {
        const active = [...activeProcesses].some(p => p.child === run.child);
        if (!active && (run.child.exitCode !== null || run.child.signalCode !== null)) {
          liveRuns.delete(id);
        }
      }
      if (stillAlive.length === 0) {
        liveRuns.clear();
        sessions.clear();
        codexBaselines.clear();
        homes.clear();
        taintedWorkspaces.clear();
        taintedSessions.clear();
      }
      for (const dir of [...createdIsolatedHomes]) {
        if (protectedDirs.has(dir)) continue;
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          createdIsolatedHomes.delete(dir);
        } catch (err) {
          errors.push(err instanceof Error ? err : new Error(String(err)));
        }
      }
      if (errors.length > 0) {
        throw new BenchAdapterCleanupError(
          `failed to clean isolated codex adapter resources: ${errors.map(e => e.message).join("; ")}`,
          protectedWorkspaces,
        );
      }
    },
  };
}
