#!/usr/bin/env node
import { formatCacheRemaining } from "./snapshot.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ALL_BENCH_MODES, type BenchMode, checkRedLines, compareBenchScores, createRealBenchAdapter, createSimulatedBenchAdapter, estimateBenchRun, formatBenchEstimate,
  getRealEngineCapabilities, isRealBenchEngine, formatBenchPreflight, formatBlindEvalFeishuSummary, loadBlindDataset, preflightBenchRun, formatBenchScore, formatRedLineReport, loadBenchScore, loadBenchTaskSet, loadRunArtifacts, probeRealEngineReadiness, redactSessionSelectionTrace, runBench, runBlindEvaluation,
  type BenchEngineAdapter, type BlindDatasetSplit, type DispatchEngineCtor, type RealBenchEngineId,
} from "./bench/index.js";
import { DispatchDecisionEngine } from "./dispatch.js";
import { BYOK_HELP, runByokCommand } from "./byok-cli.js";
import { ByokError, ByokStore } from "./byok.js";
import { EVOLUTION_CLI_HELP, runEvolutionCommand } from "./evolution-cli.js";
import { runOperatorTask } from "./operator-runner.js";
import { SCHEDULER_ENGINES } from "./portable/engines.js";
import { Ledger } from "./scheduler/ledger.js";
import { listNativeRecordFiles, readNativeSessionCardWithCache } from "./native/index.js";
import { defaultTestRegistryPath, readTestRegistry } from "./test-registry.js";

const BENCH_ENGINES_HELP = `simulated|auto|${SCHEDULER_ENGINES.join("|")}`;
const USAGE_TEXT = `Usage:\n  nexting-harness run --workspace <dir> --prompt <task> [--base-url <url>] [--model <model>] [--api-key <key> | --credential <provider>/<account>] [--max-tokens <n>] [--max-steps <n>] [--allow-shell] [--allow-unsandboxed-shell] [--ledger <file>]\n  nexting-harness redlines --run <dir> [--json] [--require-vendor-usage]\n  nexting-harness bench run --tasks <file> --out <dir> --engine <${BENCH_ENGINES_HELP}> [--mode <fresh|next|forced_legacy_resume|all>] [--approve] [--label <text>] [--test-registry <file>] [--repo <dir>] [--base-ref <ref>] [--keep-replicas] [--model <model>] [--codex-effort <level>]\n    (prints the token estimate; executes selected modes only with --approve)\n  nexting-harness bench compare <previous score.json> <new score.json>\n  nexting-harness bench blind-eval --dataset <file> (--baseline <dispatch.js> | --allow-self-check) [--split <all|dev|blind_holdout>] [--bootstrap <n>] [--seed <n>] [--out <dir>] [--json]\n  nexting-harness bench redact --in <raw.json> --out <redacted.json>\n  nexting-harness snapshot [--limit <n>] [--computer-id <id>] [--json] [--claude-root <dir>] [--codex-root <dir>] [--test-registry <file> | --no-test-registry]\n    (read-only: cards for the newest local Claude Code / Codex sessions; test sessions listed in the test registry,\n     default ~/.nexting-harness/test-sessions.json or $NEXTING_HARNESS_TEST_REGISTRY, are excluded)`;

export async function runHarnessCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  writeOut: (line: string) => void = line => process.stdout.write(`${line}\n`),
  writeErr: (line: string) => void = line => process.stderr.write(`${line}\n`),
  byok = new ByokStore(),
): Promise<number> {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") { writeOut(USAGE_TEXT + "\n" + BYOK_HELP + "\n" + EVOLUTION_CLI_HELP); return 0; }
  if (argv[0] === "byok") return runByokCommand(argv.slice(1), byok, writeOut, writeErr);
  if (argv[0] === "redlines") return runRedLinesCommand(argv.slice(1), writeOut, writeErr);
  if (argv[0] === "bench") return runBenchCommand(argv.slice(1), env, writeOut, writeErr);
  if (argv[0] === "snapshot") return runSnapshotCommand(argv.slice(1), env, writeOut, writeErr);
  if (["consent", "feedback", "preferences", "shadow", "blind-eval", "redact-case", "clear-learning"].includes(argv[0]!)) {
    return runEvolutionCommand(argv[0]!, argv.slice(1), env, writeOut, writeErr);
  }
  if (argv[0] !== "run") { writeErr(`Unknown command: ${argv[0]}\n${USAGE_TEXT}`); return 2; }

  let workspaceDir = "", prompt = "", baseUrl: string | undefined, model: string | undefined, apiKey: string | undefined;
  let credential: string | undefined;
  let maxTokens: number | undefined, maxSteps: number | undefined, allowShell = false, allowUnsandboxedShell = false, ledgerPath: string | undefined;

  try {
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--help" || arg === "-h") { writeOut(USAGE_TEXT); return 0; }
      const nextVal = () => {
        const v = argv[++i];
        if (v === undefined) throw new Error(`Missing value for ${arg}`);
        return v;
      };
      if (arg === "--workspace") workspaceDir = nextVal();
      else if (arg === "--prompt") prompt = nextVal();
      else if (arg === "--base-url") baseUrl = nextVal();
      else if (arg === "--model") model = nextVal();
      else if (arg === "--api-key") apiKey = nextVal();
      else if (arg === "--credential") credential = nextVal();
      else if (arg === "--max-tokens") {
        const n = Number(nextVal());
        if (!Number.isFinite(n) || n <= 0) throw new Error("--max-tokens must be a positive number");
        maxTokens = Math.round(n);
      } else if (arg === "--max-steps") {
        const n = Number(nextVal());
        if (!Number.isFinite(n) || n < 1) throw new Error("--max-steps must be a positive integer");
        maxSteps = Math.round(n);
      } else if (arg === "--allow-shell") allowShell = true;
      else if (arg === "--allow-unsandboxed-shell") allowUnsandboxedShell = true;
      else if (arg === "--ledger") ledgerPath = nextVal();
      else { writeErr(`Unknown option: ${arg}\n${USAGE_TEXT}`); return 2; }
    }
  } catch (err) {
    writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  if (!workspaceDir.trim() || !prompt.trim()) { writeErr(`Both --workspace and --prompt are required.\n${USAGE_TEXT}`); return 2; }

  try {
    if (credential !== undefined) {
      if (apiKey !== undefined) throw new ByokError("byok_conflicting_key_option");
      const account = byok.account(credential);
      if (!account) throw new ByokError("byok_key_missing");
      if (!account.baseUrl || ["anthropic", "google"].includes(account.provider)) throw new ByokError("byok_provider_unsupported");
      if (baseUrl !== undefined && baseUrl.replace(/\/+$/, "") !== account.baseUrl) throw new ByokError("byok_endpoint_mismatch");
      baseUrl = account.baseUrl;
      apiKey = byok.key(account);
    }
    const ledger = ledgerPath ? new Ledger(path.resolve(ledgerPath)) : null;
    const result = await runOperatorTask({
      workspaceDir: path.resolve(workspaceDir), prompt, model: { baseUrl, model, apiKey, env, ...(credential !== undefined ? { sanitizeCredential: true } : {}) },
      ...(maxTokens !== undefined ? { maxTokens } : {}), ...(maxSteps !== undefined ? { maxSteps } : {}),
      allowShell, allowUnsandboxedShell, ledger,
    });
    writeOut(JSON.stringify({
      status: result.status, taskId: result.taskId, sessionId: result.sessionId, finalText: result.finalText,
      artifacts: result.artifacts, artifactsComplete: result.artifactsComplete,
      toolCalls: result.toolCalls, usage: result.usage, taskLedger: result.taskLedger,
    }, null, 2));
    return result.status === "completed" ? 0 : 1;
  } catch (err) {
    writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function runRedLinesCommand(args: readonly string[], writeOut: (line: string) => void, writeErr: (line: string) => void): number {
  let runDir = "", asJson = false, requireVendorUsage = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") { writeOut(USAGE_TEXT); return 0; }
    if (arg === "--run") {
      const v = args[++i];
      if (v === undefined) { writeErr(`Error: Missing value for --run\n${USAGE_TEXT}`); return 2; }
      runDir = v;
    } else if (arg === "--json") asJson = true;
    else if (arg === "--require-vendor-usage") requireVendorUsage = true;
    else { writeErr(`Unknown option: ${arg}\n${USAGE_TEXT}`); return 2; }
  }
  if (!runDir.trim()) { writeErr(`--run is required.\n${USAGE_TEXT}`); return 2; }
  let results;
  try { results = checkRedLines(loadRunArtifacts(path.resolve(runDir))); }
  catch (err) { writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`); return 2; }
  if (asJson) writeOut(JSON.stringify(results, null, 2));
  else for (const line of formatRedLineReport(results)) writeOut(line);
  const failed = results.some(r => r.violations.length > 0 || (requireVendorUsage && r.unchecked.length > 0));
  return failed ? 1 : 0;
}

function buildBenchAdapter(
  engineName: string,
  opts: { testRegistryPath: string | null; model?: string; codexEffort?: string; env: NodeJS.ProcessEnv },
): BenchEngineAdapter | null {
  if (engineName === "simulated") return createSimulatedBenchAdapter();
  if (isRealBenchEngine(engineName)) {
    return createRealBenchAdapter({
      engines: [engineName],
      testRegistryPath: opts.testRegistryPath,
      ...(opts.model ? { model: opts.model, engineModels: { [engineName]: opts.model } } : {}),
      ...(opts.codexEffort ? { codexReasoningEffort: opts.codexEffort } : {}),
      env: opts.env,
    });
  }
  if (engineName === "auto") {
    const primary: readonly RealBenchEngineId[] = ["cc", "codex"];
    const ready: RealBenchEngineId[] = [];
    for (const id of primary) {
      if (probeRealEngineReadiness(id, { env: opts.env })) ready.push(id);
    }
    if (ready.length === 0) {
      for (const id of SCHEDULER_ENGINES) {
        if (primary.includes(id)) continue;
        if (probeRealEngineReadiness(id, { env: opts.env })) ready.push(id);
      }
    }
    if (ready.length === 0) {
      throw new Error(`no authenticated local engine found for --engine auto (checked ${SCHEDULER_ENGINES.join(", ")})`);
    }
    return createRealBenchAdapter({
      engines: ready,
      testRegistryPath: opts.testRegistryPath,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.codexEffort ? { codexReasoningEffort: opts.codexEffort } : {}),
      env: opts.env,
    });
  }
  return null;
}

async function runBenchCommand(
  args: readonly string[], env: NodeJS.ProcessEnv, writeOut: (line: string) => void, writeErr: (line: string) => void,
): Promise<number> {
  const sub = args[0];
  if (sub === "compare") {
    const files = args.slice(1);
    if (files.length !== 2 || files.some(f => f.startsWith("-"))) { writeErr(`bench compare needs two score files.\n${USAGE_TEXT}`); return 2; }
    try {
      for (const line of compareBenchScores(loadBenchScore(path.resolve(files[0]!)), loadBenchScore(path.resolve(files[1]!)))) writeOut(line);
      return 0;
    } catch (err) { writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`); return 2; }
  }
  if (sub === "blind-eval") return runBlindEvalCliCommand(args.slice(1), writeOut, writeErr);
  if (sub === "redact") return runBlindRedactCliCommand(args.slice(1), writeOut, writeErr);
  if (sub !== "run") { writeErr(`Unknown bench command: ${sub ?? "(none)"}\n${USAGE_TEXT}`); return 2; }
  let tasksFile = "", outDir = "", engineName = "", approve = false, label: string | null = null;
  let repoDir: string | null = null, baseRef: string | null = null, keepReplicas = false;
  let model: string | undefined, codexEffort: string | undefined;
  const selectedModes = new Set<BenchMode>();
  let routingPolicy: "shadow" | "codex_smart_v1" | undefined;
  let testRegistryPath: string | null = defaultTestRegistryPath(env);
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    const value = () => { const v = args[++i]; if (v === undefined || v.startsWith("--")) throw new Error(`Missing value for ${arg}`); return v; };
    try {
      if (arg === "--tasks") tasksFile = value();
      else if (arg === "--out") outDir = value();
      else if (arg === "--engine") engineName = value();
      else if (arg === "--label") label = value();
      else if (arg === "--test-registry") testRegistryPath = path.resolve(value());
      else if (arg === "--repo") repoDir = path.resolve(value());
      else if (arg === "--base-ref") baseRef = value();
      else if (arg === "--model") model = value();
      else if (arg === "--codex-effort") codexEffort = value();
      else if (arg === "--mode") {
        for (const name of value().split(",").map(s => s.trim())) {
          if (name === "all") ALL_BENCH_MODES.forEach(mode => selectedModes.add(mode));
          else if (ALL_BENCH_MODES.includes(name as BenchMode)) selectedModes.add(name as BenchMode);
          else throw new Error(`Unknown benchmark mode: ${name}`);
        }
      }
      else if (arg === "--routing-policy") {
        const rp = value();
        if (rp !== "shadow" && rp !== "codex_smart_v1") throw new Error("--routing-policy must be shadow or codex_smart_v1");
        routingPolicy = rp;
      }
      else if (arg === "--keep-replicas") keepReplicas = true;
      else if (arg === "--approve") approve = true;
      else { writeErr(`Unknown option: ${arg}\n${USAGE_TEXT}`); return 2; }
    } catch (err) { writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`); return 2; }
  }
  if (!tasksFile || !outDir || !engineName) { writeErr(`bench run needs --tasks, --out and --engine.\n${USAGE_TEXT}`); return 2; }
  const availableEngines = ["simulated", "auto", ...SCHEDULER_ENGINES];
  if (engineName !== "simulated" && engineName !== "auto" && !isRealBenchEngine(engineName)) {
    writeErr(`Unknown --engine ${engineName}; available: ${availableEngines.join(", ")}`);
    return 2;
  }
  let loaded;
  try { loaded = loadBenchTaskSet(path.resolve(tasksFile)); } catch (err) { writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`); return 2; }
  // D4: the estimate is always printed before anything runs; execution needs an explicit --approve.
  const modes = selectedModes.size ? [...selectedModes] : undefined;
  const estimate = estimateBenchRun(loaded.set, { modes, multiStep: engineName !== "simulated" || Boolean(loaded.set.replica || loaded.set.tasks.some(t => t.replica)) });
  for (const line of formatBenchEstimate(estimate, loaded.set)) writeOut(line);
  const preflight = preflightBenchRun({ set: loaded.set, taskSetFile: loaded.file, repoDir, baseRef });
  if (!preflight.ok) {
    for (const line of formatBenchPreflight(preflight)) writeErr(line);
    return 1;
  }
  if (!approve) { writeOut("未执行：确认上面的预估后，加 --approve 重新运行才会真正执行。"); return 0; }
  let adapter: BenchEngineAdapter | null;
  try {
    adapter = buildBenchAdapter(engineName, { testRegistryPath, model, codexEffort, env });
  } catch (err) {
    writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (!adapter) { writeErr(`Unknown --engine ${engineName}; available: ${availableEngines.join(", ")}`); return 2; }
  writeOut(`已确认，开始执行（引擎 ${adapter.name}）`);
  try {
    const result = await runBench({
      set: loaded.set, taskSetFile: loaded.file, taskSetSha256: loaded.sha256, adapter, outDir: path.resolve(outDir),
      modes, approve: true, testRegistryPath, label, repoDir, baseRef, keepReplicas,
      ...(routingPolicy ? { routingPolicy } : {}),
      onTaskDone: (mode, res, index, total) => {
        if (!adapter!.createsNativeSessions) return;
        const ver = res.verified === undefined ? "" : res.verified ? " verified=PASS" : " verified=FAIL";
        const sh = res.shadowAdvice
          ? ` shadow=${res.shadowAdvice.recommendedAction}(${res.shadowAdvice.estimatedBudgetSavingsPct >= 0 ? "+" : ""}${res.shadowAdvice.estimatedBudgetSavingsPct}%${res.shadowAdvice.guardrail ? `,${res.shadowAdvice.guardrail}` : ""})`
          : "";
        writeOut(`  [${mode} ${index}/${total}] ${res.taskId} (${res.engine}/${res.action}) -> ${res.status}${ver} tokens=${res.tokens.toLocaleString("en-US")}${sh} interventions=${res.humanInterventions}`);
      },
    });
    if (!result.executed) return 1;
    for (const line of formatBenchScore(result.score)) writeOut(line);
    writeOut(`成绩文件：${result.scoreFile}`);
    const requireVendor = adapter.createsNativeSessions
      && adapter.engines.every(id => isRealBenchEngine(id) && getRealEngineCapabilities(id).supportsNativeUsageAudit);
    const failed = result.score.modes.some(m => m.redLineViolations > 0 || (requireVendor && m.redLineUnchecked > 0));
    return failed ? 1 : 0;
  } catch (err) { writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`); return 1; }
}

async function runBlindEvalCliCommand(
  args: readonly string[], writeOut: (line: string) => void, writeErr: (line: string) => void,
): Promise<number> {
  let datasetFile = "", baselineModule = "", outDir = "", asJson = false, allowSelfCheck = false;
  let split: BlindDatasetSplit | "all" = "all";
  let bootstrapIterations = 2000, seed = 42;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const val = () => { const v = args[++i]; if (v === undefined || v.startsWith("--")) throw new Error(`Missing value for ${arg}`); return v; };
    try {
      if (arg === "--dataset") datasetFile = val();
      else if (arg === "--baseline") baselineModule = val();
      else if (arg === "--allow-self-check") allowSelfCheck = true;
      else if (arg === "--out") outDir = val();
      else if (arg === "--split") {
        const s = val();
        if (s !== "all" && s !== "dev" && s !== "blind_holdout") throw new Error("--split must be all, dev, or blind_holdout");
        split = s;
      } else if (arg === "--bootstrap") {
        const b = Number(val());
        if (!Number.isInteger(b) || b < 100) throw new Error("--bootstrap must be an integer >= 100");
        bootstrapIterations = b;
      } else if (arg === "--seed") {
        const s = Number(val());
        if (!Number.isInteger(s)) throw new Error("--seed must be an integer");
        seed = s;
      } else if (arg === "--json") asJson = true;
      else { writeErr(`Unknown option: ${arg}\n${USAGE_TEXT}`); return 2; }
    } catch (err) { writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`); return 2; }
  }
  if (!datasetFile) { writeErr(`bench blind-eval requires --dataset <file>\n${USAGE_TEXT}`); return 2; }
  if (!baselineModule && !allowSelfCheck) {
    writeErr(`bench blind-eval requires an independent --baseline <dispatch.js> (or --allow-self-check for smoke check)\n${USAGE_TEXT}`);
    return 2;
  }
  try {
    const dataset = loadBlindDataset(path.resolve(datasetFile));
    let baselineEngine: DispatchEngineCtor = DispatchDecisionEngine;
    let baselineLabel = "builtin";
    if (baselineModule) {
      const mod = await import(pathToFileURL(path.resolve(baselineModule)).href) as { DispatchDecisionEngine?: DispatchEngineCtor };
      if (!mod.DispatchDecisionEngine) throw new Error(`${baselineModule} does not export DispatchDecisionEngine`);
      baselineEngine = mod.DispatchDecisionEngine;
      baselineLabel = path.basename(baselineModule);
    }
    const report = await runBlindEvaluation({
      dataset,
      baselineEngine,
      candidateEngine: DispatchDecisionEngine,
      baselineLabel,
      candidateLabel: "current",
      split,
      bootstrapIterations,
      seed,
      allowSelfCheck,
    });
    const summaryMd = formatBlindEvalFeishuSummary(report);
    if (outDir) {
      const targetDir = path.resolve(outDir);
      fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(targetDir, "blind-eval-report.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
      fs.writeFileSync(path.join(targetDir, "blind-eval-summary.md"), `${summaryMd}\n`, { mode: 0o600 });
    }
    if (asJson) writeOut(JSON.stringify(report, null, 2));
    else writeOut(summaryMd);
    return report.allRedlinesPassed ? 0 : 1;
  } catch (err) {
    writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function runBlindRedactCliCommand(
  args: readonly string[], writeOut: (line: string) => void, writeErr: (line: string) => void,
): number {
  let inFile = "", outFile = "";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const val = () => { const v = args[++i]; if (v === undefined || v.startsWith("--")) throw new Error(`Missing value for ${arg}`); return v; };
    try {
      if (arg === "--in") inFile = val();
      else if (arg === "--out") outFile = val();
      else { writeErr(`Unknown option: ${arg}\n${USAGE_TEXT}`); return 2; }
    } catch (err) { writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`); return 2; }
  }
  if (!inFile || !outFile) { writeErr(`bench redact requires --in <raw.json> and --out <redacted.json>\n${USAGE_TEXT}`); return 2; }
  try {
    const raw = JSON.parse(fs.readFileSync(path.resolve(inFile), "utf8"));
    const items = Array.isArray(raw) ? raw : [raw];
    const redacted = items.map((item, idx) => redactSessionSelectionTrace({
      id: typeof item?.id === "string" ? item.id : `trace_${idx + 1}`,
      now: typeof item?.now === "number" ? item.now : Date.now(),
      request: item.request,
      sessions: item.sessions ?? [],
    }));
    const payload = Array.isArray(raw) ? redacted : redacted[0];
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.resolve(outFile), `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    writeOut(`Redacted ${redacted.length} trace(s) -> ${path.resolve(outFile)}`);
    return 0;
  } catch (err) {
    writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

async function runSnapshotCommand(
  argv: readonly string[], env: NodeJS.ProcessEnv, writeOut: (line: string) => void, writeErr: (line: string) => void,
): Promise<number> {
  let limit = 10, computerId = os.hostname(), json = false, claudeRoot: string | undefined, codexRoot: string | undefined;
  let testRegistryPath: string | null = defaultTestRegistryPath(env);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--limit" && Number.isInteger(Number(argv[i + 1])) && Number(argv[i + 1]) > 0) limit = Number(argv[++i]);
    else if (arg === "--computer-id" && argv[i + 1]) computerId = argv[++i]!;
    else if (arg === "--json") json = true;
    else if (arg === "--claude-root" && argv[i + 1]) claudeRoot = path.resolve(argv[++i]!);
    else if (arg === "--codex-root" && argv[i + 1]) codexRoot = path.resolve(argv[++i]!);
    else if (arg === "--test-registry" && argv[i + 1]) testRegistryPath = path.resolve(argv[++i]!);
    else if (arg === "--no-test-registry") testRegistryPath = null;
    else { writeErr(`Unknown or invalid option: ${arg}\n${USAGE_TEXT}`); return 2; }
  }
  if (testRegistryPath === null) writeErr("Test registry disabled (--no-test-registry): test sessions are not excluded.");
  else {
    // Missing or unreadable registries never fail the read; they exclude nothing and say so on stderr.
    const registry = readTestRegistry(testRegistryPath);
    if (registry.status === "missing") writeErr(`No test registry at ${testRegistryPath}; no registered test sessions excluded.`);
    else if (registry.status === "corrupt") writeErr(`Test registry ${testRegistryPath} is unreadable (${registry.error}); treated as empty, no registered test sessions excluded.`);
  }
  // Test sessions are dropped before the limit is applied, so `--limit n` still yields up to n real sessions.
  const cards = [];
  const observedAt = Date.now();
  const files = await listNativeRecordFiles({ ...(claudeRoot ? { claudeRoot } : {}), ...(codexRoot ? { codexRoot } : {}) });
  for (const { file, engine } of files) {
    if (cards.length >= limit) break;
    try {
      const card = await readNativeSessionCardWithCache(file, { computerId, engine, testRegistryPath, now: () => observedAt });
      if (card) cards.push(card);
    } catch (err) {
      writeErr(`Skipped ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (json) {
    writeOut(JSON.stringify(cards.map(({ card: { cacheRemainingMs, ...card } }) => card), null, 2));
    return 0;
  }
  for (const { card: c } of cards) {
    writeOut([
      `${c.engine} ${c.sessionId}  ${c.lifecycle}  cache=${c.cacheState}  turns=${c.turnCount}  context=${c.contextTokens}  cacheRemaining=${c.cacheRemainingMs === null ? "unknown" : formatCacheRemaining(c.cacheRemainingMs)}`,
      `  dir=${c.workspaceDir}${c.gitContext ? `  branch=${c.gitContext.branch}` : ""}  last=${c.lastActivityAt === null ? "unknown" : new Date(c.lastActivityAt).toISOString()}`,
      `  human: ${c.lastHumanMessage === null ? "(none)" : c.lastHumanMessage.slice(0, 160)}`,
      `  files(${c.touchedFiles.length}): ${c.touchedFiles.slice(0, 5).join(", ")}${c.touchedFiles.length > 5 ? ", ..." : ""}`,
      `  prs: ${c.linkedPullRequests.join(", ") || "(none)"}`,
    ].join("\n"));
  }
  return 0;
}

const isDirectEntry = Boolean(process.argv[1]) && (() => {
  try { return fs.realpathSync(process.argv[1]!) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(process.argv[1]!) === fileURLToPath(import.meta.url); }
})();
if (isDirectEntry) runHarnessCli(process.argv.slice(2)).then(code => { process.exitCode = code; });
