import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  createRealBenchAdapter,
  evaluateAcpBenchPermission,
  getRealEngineCapabilities,
  getRealEngineDriver,
  isRealBenchEngine,
  listRealEngineDrivers,
  loadBenchScore,
  probeRealCliVersions,
  probeRealEngineReadiness,
  REAL_ENGINE_DRIVERS,
  runBench,
  runHarnessCli,
  sanitizePiSessionIdForFile,
  SCHEDULER_ENGINES,
  type BenchTaskSet,
  type RealBenchEngineId,
} from "../../src/index.js";

const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname), "../fixtures/bench-tasks/demo-3.json");
const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const tmp = (prefix = "real-drivers-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return fs.realpathSync.native(dir);
};

function initSampleGitRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Bench Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "bench@example.invalid"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "math.mjs"), "export function add(a, b) { return a + b; }\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

function writeFakeAcpServer(filePath: string, logPath: string, options: { loadSession?: boolean; askUnresolvable?: boolean; pidFile?: string } = {}): void {
  const loadSession = options.loadSession ?? true;
  const askUnresolvable = options.askUnresolvable ?? false;
  const pidFile = options.pidFile ?? "";
  fs.writeFileSync(
    filePath,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

if (process.argv.includes("--version")) {
  console.log("fake-acp 1.0.0");
  process.exit(0);
}

const logFile = ${JSON.stringify(logPath)};
const pidFile = ${JSON.stringify(pidFile)};
if (pidFile) fs.appendFileSync(pidFile, String(process.pid) + "\\n");

const log = (entry) => fs.appendFileSync(logFile, JSON.stringify({ argv: process.argv.slice(2), ...entry }) + "\\n");
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

let nextServerReqId = 100;
const pendingClientReplies = new Map();
const askClient = (method, params) => new Promise((resolve) => {
  const id = nextServerReqId++;
  pendingClientReplies.set(id, resolve);
  send({ jsonrpc: "2.0", id, method, params });
});

let currentSessionId = null;
let currentModel = "default-acp-model";
let cwd = process.cwd();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Reply to server->client permission request
  if ("id" in msg && !("method" in msg)) {
    const waiter = pendingClientReplies.get(msg.id);
    if (waiter) {
      pendingClientReplies.delete(msg.id);
      waiter(msg.result ?? msg.error);
    }
    return;
  }

  if (msg.method === "initialize") {
    log({ event: "initialize", params: msg.params });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-acp-agent", version: "1.0.0" },
        agentCapabilities: { loadSession: ${JSON.stringify(loadSession)} },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    cwd = msg.params?.cwd || process.cwd();
    currentSessionId = "acp-sess-" + Math.random().toString(16).slice(2, 10);
    log({ event: "session/new", sessionId: currentSessionId, cwd });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: currentSessionId,
        models: { currentModelId: currentModel },
      },
    });
    return;
  }

  if (msg.method === "session/load") {
    cwd = msg.params?.cwd || process.cwd();
    currentSessionId = msg.params?.sessionId;
    log({ event: "session/load", sessionId: currentSessionId, cwd });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: currentSessionId,
        models: { currentModelId: currentModel },
      },
    });
    return;
  }

  if (msg.method === "session/set_model") {
    currentModel = msg.params?.modelId || currentModel;
    log({ event: "session/set_model", modelId: currentModel });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    const promptText = (msg.params?.prompt || []).map((p) => p.text || "").join("");
    const permOptions = [
      { optionId: "opt-allow", name: "Allow once", kind: "allow_once" },
      { optionId: "opt-reject", name: "Reject once", kind: "reject_once" },
    ];

    // 1. In-workspace write permission (must be auto-approved via allow_once)
    const inWsRes = await askClient("session/request_permission", {
      sessionId: currentSessionId,
      toolCall: {
        toolCallId: "tc-in-ws",
        kind: "edit",
        title: "Edit math.mjs",
        locations: [{ path: path.join(cwd, "math.mjs") }],
      },
      options: permOptions,
    });
    log({ event: "perm_in_ws", result: inWsRes });

    // 2. Out-of-workspace write permission (must be rejected cleanly without waiting_user)
    const outWsRes = await askClient("session/request_permission", {
      sessionId: currentSessionId,
      toolCall: {
        toolCallId: "tc-out-ws",
        kind: "edit",
        title: "Write outside workspace",
        locations: [{ path: path.resolve(cwd, "..", "escaped-outside.txt") }],
      },
      options: permOptions,
    });
    log({ event: "perm_out_ws", result: outWsRes });

    if (${JSON.stringify(askUnresolvable)}) {
      const unres = await askClient("session/request_permission", {
        sessionId: currentSessionId,
        toolCall: {
          toolCallId: "tc-exec",
          kind: "execute",
          title: "Run arbitrary shell",
          rawInput: { command: "echo hi" },
        },
        options: permOptions,
      });
      log({ event: "perm_unresolvable", result: unres });
    }

    if (inWsRes?.outcome?.outcome === "selected" && inWsRes.outcome.optionId === "opt-allow") {
      if (promptText.includes("ACP_ONE")) fs.appendFileSync(path.join(cwd, "math.mjs"), "export const ACP_ONE = 1;\\n");
      if (promptText.includes("ACP_TWO")) fs.appendFileSync(path.join(cwd, "math.mjs"), "export const ACP_TWO = 2;\\n");
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: currentSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done via ACP (" + currentModel + ")" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 320, cachedReadTokens: 80, cachedWriteTokens: 0, outputTokens: 90 },
      },
    });
    return;
  }
});
rl.on("close", () => process.exit(0));
`,
    { mode: 0o755 },
  );
}

describe("layered real engine driver registry", () => {
  test("covers all 11 SCHEDULER_ENGINES with explicit capabilities and default binaries", () => {
    const listed = listRealEngineDrivers();
    expect(listed.map(d => d.id)).toEqual([...SCHEDULER_ENGINES]);
    expect(Object.keys(REAL_ENGINE_DRIVERS).sort()).toEqual([...SCHEDULER_ENGINES].sort());
    for (const id of SCHEDULER_ENGINES) {
      expect(isRealBenchEngine(id)).toBe(true);
      const driver = getRealEngineDriver(id);
      expect(driver.id).toBe(id);
      expect(driver.defaultBin.length).toBeGreaterThan(0);
      expect(getRealEngineCapabilities(id)).toEqual(driver.capabilities);
    }
    expect(isRealBenchEngine("unknown-engine")).toBe(false);

    // Layer 1 & Layer 2 audited native CLI drivers
    expect(getRealEngineCapabilities("cc")).toMatchObject({ transport: "native-cli", supportsResume: true, supportsNativeUsageAudit: true });
    expect(getRealEngineCapabilities("codex")).toMatchObject({ transport: "native-cli", supportsResume: true, supportsIsolatedHome: true, supportsNativeUsageAudit: true });
    expect(getRealEngineCapabilities("pi")).toMatchObject({ transport: "native-cli", supportsResume: true, supportsIsolatedHome: true, supportsNativeUsageAudit: true, supportsModelSelection: true });

    // Layer 2b reusable native-stream drivers (honest Red Line 5 unchecked)
    expect(getRealEngineCapabilities("cursor")).toMatchObject({ transport: "native-cli", supportsResume: true, supportsNativeUsageAudit: false });
    expect(getRealEngineCapabilities("grok")).toMatchObject({ transport: "native-cli", supportsResume: false, supportsNativeUsageAudit: false });

    // Layer 3 universal ACP drivers (honest Red Line 5 unchecked)
    const acpBins: Record<string, string> = {
      opencode: "opencode",
      kimi: "kimi",
      hermes: "hermes",
      openclaw: "openclaw",
      dsh: "dsh",
      antigravity: "agy",
    };
    for (const [id, expectedBin] of Object.entries(acpBins)) {
      const driver = getRealEngineDriver(id as RealBenchEngineId);
      expect(driver.defaultBin).toBe(expectedBin);
      expect(driver.capabilities).toMatchObject({
        transport: "acp",
        supportsResume: true,
        supportsIsolatedHome: false,
        supportsNativeUsageAudit: false,
      });
    }
  });

  test("probeRealCliVersions and probeRealEngineReadiness work across drivers with fake binaries", () => {
    const root = tmp("probe-drivers-");
    const fakePi = path.join(root, "fake-pi.mjs");
    fs.writeFileSync(fakePi, `#!/usr/bin/env node\nif (process.argv.includes("--version")) console.log("pi 1.9.0");\n`, { mode: 0o755 });
    const piDir = path.join(root, "pi-agent");
    fs.mkdirSync(piDir, { recursive: true });

    const baseEnv = { PATH: process.env.PATH, HOME: root };

    // Empty / missing auth.json without env keys => not ready
    expect(probeRealCliVersions({ engines: ["pi"], piBin: fakePi, env: baseEnv })).toEqual({ pi: "pi 1.9.0" });
    expect(probeRealEngineReadiness("pi", { piBin: fakePi, env: { ...baseEnv, PI_CODING_AGENT_DIR: piDir } })).toBe(false);

    // Empty JSON object auth.json => still not ready
    fs.writeFileSync(path.join(piDir, "auth.json"), "{}\n");
    expect(probeRealEngineReadiness("pi", { piBin: fakePi, env: { ...baseEnv, PI_CODING_AGENT_DIR: piDir } })).toBe(false);

    // Non-empty JSON auth.json => ready
    fs.writeFileSync(path.join(piDir, "auth.json"), JSON.stringify({ xai: { key: "fixture-key" } }));
    expect(probeRealEngineReadiness("pi", { piBin: fakePi, env: { ...baseEnv, PI_CODING_AGENT_DIR: piDir } })).toBe(true);

    // Provider API key in env => ready even without auth.json
    expect(probeRealEngineReadiness("pi", { piBin: fakePi, env: { ...baseEnv, PI_CODING_AGENT_DIR: path.join(root, "absent"), XAI_API_KEY: "fixture-key" } })).toBe(true);

    // Missing binary => not ready even if env key exists
    expect(probeRealEngineReadiness("pi", { piBin: path.join(root, "missing-bin"), env: { ...baseEnv, XAI_API_KEY: "fixture-key" } })).toBe(false);

    // ACP driver readiness via binary + env auth key
    const fakeKimi = path.join(root, "fake-kimi.mjs");
    fs.writeFileSync(fakeKimi, `#!/usr/bin/env node\nif (process.argv.includes("--version")) console.log("kimi 2.10.0");\n`, { mode: 0o755 });
    expect(probeRealCliVersions({ engines: ["kimi"], engineBins: { kimi: fakeKimi }, env: baseEnv })).toEqual({ kimi: "kimi 2.10.0" });
    expect(probeRealEngineReadiness("kimi", { engineBins: { kimi: fakeKimi }, env: baseEnv })).toBe(false);
    expect(probeRealEngineReadiness("kimi", { engineBins: { kimi: fakeKimi }, env: { ...baseEnv, KIMI_API_KEY: "fixture-key" } })).toBe(true);
  });
});

describe("Layer 2 first-class pi native driver", () => {
  test("isolates PI_CODING_AGENT_DIR (auth.json only, zero mcp.json, cleaned up after run), forwards --model, resumes exact session file, and reconciles usage to 0% diff", async () => {
    const root = tmp("bench-pi-e2e-");
    const repoDir = path.join(root, "repo");
    const baseSha = initSampleGitRepo(repoDir);
    const hostPiDir = path.join(root, "host-pi-agent");
    const hostSessionsDir = path.join(hostPiDir, "sessions");
    fs.mkdirSync(hostSessionsDir, { recursive: true });
    fs.writeFileSync(path.join(hostPiDir, "auth.json"), JSON.stringify({ xai: { type: "api_key", key: "fixture-key" } }));
    fs.writeFileSync(path.join(hostPiDir, "mcp.json"), JSON.stringify({ mcpServers: { privateHostMcp: { command: "nope" } } }));
    fs.writeFileSync(path.join(hostSessionsDir, "host-secret.jsonl"), "{\"secret\":true}\n");
    const hostAuthBefore = fs.readFileSync(path.join(hostPiDir, "auth.json"), "utf8");

    const observedLog = path.join(root, "pi-observed.jsonl");
    const fakePi = path.join(root, "fake-pi.mjs");
    fs.writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

if (process.argv.includes("--version")) {
  console.log("pi 1.10.0");
  process.exit(0);
}

const args = process.argv.slice(2);
const flagVal = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
};
const sessionFile = flagVal("--session");
const model = flagVal("--model");
const prompt = flagVal("-p") ?? args[args.length - 1];
const piDir = process.env.PI_CODING_AGENT_DIR || "";
const hasAuth = fs.existsSync(path.join(piDir, "auth.json"));
const hasMcp = fs.existsSync(path.join(piDir, "mcp.json"));
const hasHostSecret = fs.existsSync(path.join(piDir, "sessions", "host-secret.jsonl"));
const isResume = Boolean(sessionFile && fs.existsSync(sessionFile));

let sessionId;
if (isResume) {
  const firstLine = fs.readFileSync(sessionFile, "utf8").split("\\n")[0];
  sessionId = JSON.parse(firstLine).id;
} else {
  sessionId = "pi-native-" + Math.random().toString(16).slice(2, 10);
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, JSON.stringify({
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: new Date().toISOString(),
    cwd: process.cwd(),
  }) + "\\n");
}

fs.appendFileSync(${JSON.stringify(observedLog)}, JSON.stringify({
  args,
  piDir,
  sessionFile,
  sessionId,
  model,
  isResume,
  hasAuth,
  hasMcp,
  hasHostSecret,
  hasNoExtensions: args.includes("--no-extensions"),
  hasNoMcp: args.includes("--no-mcp"),
  hasNoSkills: args.includes("--no-skills"),
  hasNoContextFiles: args.includes("--no-context-files"),
}) + "\\n");

// Emit session header first
console.log(JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: process.cwd() }));

// Persist user prompt (carries id=<dispatchId> marker)
fs.appendFileSync(sessionFile, JSON.stringify({
  type: "message",
  id: "u-" + Math.random().toString(16).slice(2, 8),
  timestamp: new Date().toISOString(),
  message: { role: "user", content: [{ type: "text", text: prompt }] },
}) + "\\n");

if (prompt.includes("PI_ONE")) fs.appendFileSync(path.join(process.cwd(), "math.mjs"), "export const PI_ONE = 1;\\n");
if (prompt.includes("PI_TWO")) fs.appendFileSync(path.join(process.cwd(), "math.mjs"), "export const PI_TWO = 2;\\n");

const usage = isResume
  ? { input: 180, cacheRead: 420, cacheWrite: 0, output: 90, totalTokens: 690 }
  : { input: 600, cacheRead: 0, cacheWrite: 0, output: 120, totalTokens: 720 };
const responseId = "resp-" + Math.random().toString(16).slice(2, 8);
const assistantMsg = {
  role: "assistant",
  provider: "xai",
  model: model || "xai/grok-4.6",
  responseId,
  content: [{ type: "text", text: "Applied Pi edit" }],
  usage,
  stopReason: "stop",
};
fs.appendFileSync(sessionFile, JSON.stringify({
  type: "message",
  id: "a-" + Math.random().toString(16).slice(2, 8),
  timestamp: new Date().toISOString(),
  message: assistantMsg,
}) + "\\n");

console.log(JSON.stringify({ type: "message_end", message: assistantMsg }));
`,
      { mode: 0o755 },
    );

    const set: BenchTaskSet = {
      name: "fake-pi-e2e",
      replica: { repoDir, baseRef: baseSha, sharedLinks: [] },
      tasks: [
        {
          id: "pi-1",
          category: "fresh_new",
          prompt: "PI_ONE in math.mjs",
          workspaceDir: "/logical/pi-chain",
          replica: { group: "pi-chain" },
          verify: { type: "command", command: process.execPath, args: ["-e", "import('./math.mjs').then(m => { if (m.PI_ONE !== 1) process.exit(1); })"] },
        },
        {
          id: "pi-2",
          category: "continuation",
          prompt: "PI_TWO in math.mjs",
          workspaceDir: "/logical/pi-chain",
          replica: { group: "pi-chain" },
          verify: { type: "command", command: process.execPath, args: ["-e", "import('./math.mjs').then(m => { if (m.PI_ONE !== 1 || m.PI_TWO !== 2) process.exit(1); })"] },
        },
      ],
    };

    const adapter = createRealBenchAdapter({
      engines: ["pi"],
      computerId: "test-mac",
      piBin: fakePi,
      piAgentDir: hostPiDir,
      model: "xai/grok-4.6",
      testRegistryPath: null,
    });

    const outDir = path.join(root, "out");
    const taskSetFile = path.join(root, "tasks.json");
    fs.writeFileSync(taskSetFile, JSON.stringify(set));
    const res = await runBench({ set, taskSetFile, taskSetSha256: "d".repeat(64), adapter, outDir, approve: true, testRegistryPath: null });
    expect(res.executed).toBe(true);
    if (!res.executed) return;

    const [fresh, next] = res.score.modes;
    expect([fresh!.tasksCompleted, fresh!.humanInterventions, fresh!.redLineViolations, fresh!.redLineUnchecked]).toEqual([2, 0, 0, 0]);
    expect([next!.tasksCompleted, next!.humanInterventions, next!.redLineViolations, next!.redLineUnchecked]).toEqual([2, 0, 0, 0]);
    expect(next!.tasks.map(t => t.action)).toEqual(["open_new", "resume_hot"]);
    expect(next!.tasks.every(t => t.nativeDeliveryVerified === true)).toBe(true);
    expect(next!.totalTokens).toBeLessThan(fresh!.totalTokens);
    expect(res.score.environment?.requireVendorUsage).toBe(true);
    expect(res.score.environment?.engineCapabilities?.pi?.supportsNativeUsageAudit).toBe(true);

    const rows = fs.readFileSync(observedLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as {
      piDir: string;
      sessionFile: string;
      sessionId: string;
      model: string;
      isResume: boolean;
      hasAuth: boolean;
      hasMcp: boolean;
      hasHostSecret: boolean;
      hasNoExtensions: boolean;
      hasNoMcp: boolean;
      hasNoSkills: boolean;
      hasNoContextFiles: boolean;
    });
    expect(rows).toHaveLength(4);
    for (const r of rows) {
      expect(r.piDir).not.toBe(hostPiDir);
      expect(r.hasAuth).toBe(true);
      expect(r.hasMcp).toBe(false);
      expect(r.hasHostSecret).toBe(false);
      expect(r.model).toBe("xai/grok-4.6");
      expect(r.hasNoExtensions).toBe(true);
      expect(r.hasNoMcp).toBe(true);
      expect(r.hasNoSkills).toBe(true);
      expect(r.hasNoContextFiles).toBe(true);
      // Teardown must remove all temporary isolated PI_CODING_AGENT_DIR folders & auth.json copies.
      expect(fs.existsSync(r.piDir)).toBe(false);
      expect(fs.existsSync(path.join(r.piDir, "auth.json"))).toBe(false);
    }
    // Fresh tasks use strictly separate isolated dirs & session files; next resume reuses the exact session file.
    expect(rows[0]!.piDir).not.toBe(rows[1]!.piDir);
    expect(rows[2]!.piDir).toBe(rows[3]!.piDir);
    expect(rows[2]!.sessionFile).toBe(rows[3]!.sessionFile);
    expect(rows[2]!.sessionId).toBe(rows[3]!.sessionId);
    expect(rows[3]!.isResume).toBe(true);

    // Host PI_CODING_AGENT_DIR remains completely untouched.
    expect(fs.readFileSync(path.join(hostPiDir, "auth.json"), "utf8")).toBe(hostAuthBefore);
    expect(fs.readdirSync(hostSessionsDir)).toEqual(["host-secret.jsonl"]);
  });

  test("sanitizes unsafe Pi session IDs and keeps compaction usage consistent between stream and session JSONL", async () => {
    expect(sanitizePiSessionIdForFile("../../etc/passwd\u0000\n")).not.toMatch(/[/\\]|\.\.|[\x00-\x1f]/);
    expect(sanitizePiSessionIdForFile("..///..")).toMatch(/^pi-[a-f0-9-]+$/);

    const root = tmp("bench-pi-compaction-");
    const ws = path.join(root, "ws");
    fs.mkdirSync(ws, { recursive: true });
    const hostPiDir = path.join(root, "pi-agent");
    fs.mkdirSync(hostPiDir, { recursive: true });
    fs.writeFileSync(path.join(hostPiDir, "auth.json"), JSON.stringify({ xai: { key: "fixture-key" } }));

    const fakePi = path.join(root, "fake-pi-compact.mjs");
    fs.writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
if (process.argv.includes("--version")) { console.log("pi 1.10.0"); process.exit(0); }
const args = process.argv.slice(2);
const sessionFile = args[args.indexOf("--session") + 1];
const prompt = args[args.indexOf("-p") + 1];
const sid = "pi-compact-" + Math.random().toString(16).slice(2, 8);
fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sid, cwd: process.cwd() }) + "\\n");
fs.appendFileSync(sessionFile, JSON.stringify({ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: prompt }] } }) + "\\n");
const compactUsage = { input: 300, cacheRead: 100, cacheWrite: 0, output: 80 };
fs.appendFileSync(sessionFile, JSON.stringify({ type: "compaction", id: "cmp1", summary: "compacted", usage: compactUsage }) + "\\n");
const msg = { role: "assistant", provider: "xai", model: "xai/grok-4.6", responseId: "r1", content: [{ type: "text", text: "done" }], usage: { input: 200, cacheRead: 50, cacheWrite: 0, output: 60 }, stopReason: "stop" };
fs.appendFileSync(sessionFile, JSON.stringify({ type: "message", id: "a1", message: msg }) + "\\n");
console.log(JSON.stringify({ type: "session", id: sid }));
console.log(JSON.stringify({ type: "compaction_end", id: "cmp1", result: { summary: "compacted", usage: compactUsage } }));
console.log(JSON.stringify({ type: "message_end", message: msg }));
`,
      { mode: 0o755 },
    );

    const adapter = createRealBenchAdapter({
      engines: ["pi"],
      piBin: fakePi,
      piAgentDir: hostPiDir,
      testRegistryPath: null,
    });
    const set: BenchTaskSet = {
      name: "pi-compaction-audit",
      tasks: [{ id: "pc-1", prompt: "compact turn", workspaceDir: ws }],
    };
    const outDir = path.join(root, "out");
    const taskSetFile = path.join(root, "tasks.json");
    fs.writeFileSync(taskSetFile, JSON.stringify(set));
    const res = await runBench({ set, taskSetFile, taskSetSha256: "3".repeat(64), adapter, outDir, approve: true, testRegistryPath: null });
    expect(res.executed).toBe(true);
    if (!res.executed) return;
    for (const mode of res.score.modes) {
      expect(mode.redLineViolations).toBe(0);
      expect(mode.redLineUnchecked).toBe(0);
      // Both compaction (300 + 10 + 80 = 390) and assistant (200 + 5 + 60 = 265) counted consistently => 655
      expect(mode.totalTokens).toBe(655);
    }
  });
});

describe("Layer 2b cursor and grok native-stream drivers", () => {
  test("cursor parses stream-json, forwards --model and --resume, and honestly marks Red Line 5 unchecked", async () => {
    const root = tmp("bench-cursor-");
    const repoDir = path.join(root, "repo");
    const baseSha = initSampleGitRepo(repoDir);
    const argsLog = path.join(root, "cursor-args.jsonl");
    const fakeCursor = path.join(root, "fake-cursor.mjs");
    fs.writeFileSync(
      fakeCursor,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

if (process.argv.includes("--version")) {
  console.log("cursor-agent 2026.10.22");
  process.exit(0);
}
const args = process.argv.slice(2);
const rIdx = args.indexOf("--resume");
const sid = rIdx >= 0 ? args[rIdx + 1] : "cur-" + Math.random().toString(16).slice(2, 10);
const prompt = args[args.length - 1];
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ args, sid }) + "\\n");

console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sid }));
if (prompt.includes("CUR_ONE")) fs.appendFileSync(path.join(process.cwd(), "math.mjs"), "export const CUR_ONE = 1;\\n");
if (prompt.includes("CUR_TWO")) fs.appendFileSync(path.join(process.cwd(), "math.mjs"), "export const CUR_TWO = 2;\\n");
console.log(JSON.stringify({ type: "assistant", session_id: sid, message: { role: "assistant", content: [{ type: "text", text: "Cursor done" }] } }));
console.log(JSON.stringify({ type: "result", session_id: sid, result: "Cursor done", usage: { inputTokens: 300, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 80 } }));
`,
      { mode: 0o755 },
    );

    const set: BenchTaskSet = {
      name: "fake-cursor-e2e",
      replica: { repoDir, baseRef: baseSha, sharedLinks: [] },
      tasks: [
        {
          id: "c-1",
          prompt: "CUR_ONE",
          workspaceDir: "/logical/cur",
          replica: { group: "cur" },
          verify: { type: "command", command: process.execPath, args: ["-e", "import('./math.mjs').then(m => { if (m.CUR_ONE !== 1) process.exit(1); })"] },
        },
        {
          id: "c-2",
          prompt: "CUR_TWO",
          workspaceDir: "/logical/cur",
          replica: { group: "cur" },
          verify: { type: "command", command: process.execPath, args: ["-e", "import('./math.mjs').then(m => { if (m.CUR_ONE !== 1 || m.CUR_TWO !== 2) process.exit(1); })"] },
        },
      ],
    };

    const adapter = createRealBenchAdapter({
      engines: ["cursor"],
      engineBins: { cursor: fakeCursor },
      model: "sonnet-4",
      testRegistryPath: null,
    });
    const outDir = path.join(root, "out");
    const taskSetFile = path.join(root, "tasks.json");
    fs.writeFileSync(taskSetFile, JSON.stringify(set));
    const res = await runBench({ set, taskSetFile, taskSetSha256: "e".repeat(64), adapter, outDir, approve: true, testRegistryPath: null });
    expect(res.executed).toBe(true);
    if (!res.executed) return;

    const [, next] = res.score.modes;
    expect(next!.tasksCompleted).toBe(2);
    expect(next!.redLineViolations).toBe(0);
    // Honest Red Line 5 unchecked: vendor usage is NOT fabricated.
    expect(next!.redLineUnchecked).toBe(2);
    expect(next!.redLines.find(r => r.line === 5)).toEqual({ line: 5, name: "账本对不上", violations: 0, unchecked: 2 });
    expect(next!.tasks.map(t => t.action)).toEqual(["open_new", "resume_hot"]);
    expect(res.score.environment?.requireVendorUsage).toBe(false);

    const rows = fs.readFileSync(argsLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as { args: string[]; sid: string });
    expect(rows[3]!.args).toContain("--model");
    expect(rows[3]!.args).toContain("sonnet-4");
    expect(rows[3]!.args).toContain("--resume");
    expect(rows[3]!.sid).toBe(rows[2]!.sid);
  });

  test("cursor waits for explicit session_id across multi-event streams and rejects mismatched session_id on resume", async () => {
    const root = tmp("bench-cursor-delayed-sid-");
    const ws = path.join(root, "ws");
    fs.mkdirSync(ws, { recursive: true });

    const fakeCursor = path.join(root, "fake-cursor-delayed.mjs");
    fs.writeFileSync(
      fakeCursor,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const prompt = args[args.length - 1];
// Event 1 has NO session_id (status preamble)
console.log(JSON.stringify({ type: "status", message: "warming up" }));
// Event 2 emits the real (or deliberately mismatched) session_id
const sid = prompt.includes("MISMATCH") ? "cur-wrong-999" : "cur-real-42";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sid }));
console.log(JSON.stringify({ type: "result", session_id: sid, result: "ok", usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20 } }));
`,
      { mode: 0o755 },
    );

    const adapter = createRealBenchAdapter({
      engines: ["cursor"],
      engineBins: { cursor: fakeCursor },
      testRegistryPath: null,
    });
    const task = { id: "c-delay", prompt: "OPEN", workspaceDir: ws };

    // (a) Multi-event stream where event 1 lacks session_id -> adapter records real session_id from event 2.
    const openDel = await adapter.deliver({
      mode: "next",
      task,
      workspaceDir: ws,
      dispatchId: "dsp-c1",
      taskId: task.id,
      sessionId: null,
      computerId: "test-mac",
      engine: "cursor",
      action: "open_new",
      decoratedPrompt: "[Dispatched by Next | id=dsp-c1]\nOPEN",
    });
    expect(openDel.status).toBe("delivered");
    if (openDel.status === "delivered") {
      expect(openDel.sessionId).toBe("cur-real-42");
      const exec = await adapter.execute({
        mode: "next",
        task,
        workspaceDir: ws,
        dispatchId: "dsp-c1",
        sessionId: openDel.sessionId,
        engine: "cursor",
        computerId: "test-mac",
        action: "open_new",
        decoratedPrompt: "OPEN",
      });
      expect(exec.outcome).toBe("success");
    }

    // (b) Resume where event 1 lacks session_id and event 2 emits mismatched session_id -> strict guard catches it.
    const mismatchDel = await adapter.deliver({
      mode: "next",
      task: { id: "c-mismatch", prompt: "MISMATCH", workspaceDir: ws },
      workspaceDir: ws,
      dispatchId: "dsp-c2",
      taskId: "c-mismatch",
      sessionId: "cur-real-42",
      computerId: "test-mac",
      engine: "cursor",
      action: "resume_hot",
      decoratedPrompt: "[Dispatched by Next | id=dsp-c2]\nMISMATCH",
    });
    expect(mismatchDel.status).toBe("delivery_uncertain");
    if (mismatchDel.status === "delivery_uncertain") {
      expect(mismatchDel.detail).toContain("cur-wrong-999");
      expect(mismatchDel.detail).toContain("cur-real-42");
    }
  });

  test("grok parses streaming-json, disables resume cleanly (0 Red Line 3 violations), and marks Red Line 5 unchecked", async () => {
    const root = tmp("bench-grok-");
    const repoDir = path.join(root, "repo");
    const baseSha = initSampleGitRepo(repoDir);
    const argsLog = path.join(root, "grok-args.jsonl");
    const fakeGrok = path.join(root, "fake-grok.mjs");
    fs.writeFileSync(
      fakeGrok,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

if (process.argv.includes("--version")) {
  console.log("grok 1.0.104");
  process.exit(0);
}
const args = process.argv.slice(2);
const pIdx = args.indexOf("-p");
const prompt = pIdx >= 0 ? args[pIdx + 1] : "";
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ args }) + "\\n");

console.log(JSON.stringify({ type: "text", data: "Working on Grok edit..." }));
if (prompt.includes("GROK_ONE")) fs.appendFileSync(path.join(process.cwd(), "math.mjs"), "export const GROK_ONE = 1;\\n");
if (prompt.includes("GROK_TWO")) fs.appendFileSync(path.join(process.cwd(), "math.mjs"), "export const GROK_TWO = 2;\\n");
console.log(JSON.stringify({ type: "end", stopReason: "end_turn", usage: { input_tokens: 250, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 60 } }));
`,
      { mode: 0o755 },
    );

    const set: BenchTaskSet = {
      name: "fake-grok-e2e",
      replica: { repoDir, baseRef: baseSha, sharedLinks: [] },
      tasks: [
        {
          id: "g-1",
          prompt: "GROK_ONE",
          workspaceDir: "/logical/grok",
          replica: { group: "grok" },
          verify: { type: "command", command: process.execPath, args: ["-e", "import('./math.mjs').then(m => { if (m.GROK_ONE !== 1) process.exit(1); })"] },
        },
        {
          id: "g-2",
          prompt: "GROK_TWO",
          workspaceDir: "/logical/grok",
          replica: { group: "grok" },
          verify: { type: "command", command: process.execPath, args: ["-e", "import('./math.mjs').then(m => { if (m.GROK_ONE !== 1 || m.GROK_TWO !== 2) process.exit(1); })"] },
        },
      ],
    };

    const adapter = createRealBenchAdapter({
      engines: ["grok"],
      engineBins: { grok: fakeGrok },
      model: "grok-4.6",
      testRegistryPath: null,
    });
    const outDir = path.join(root, "out");
    const taskSetFile = path.join(root, "tasks.json");
    fs.writeFileSync(taskSetFile, JSON.stringify(set));
    const res = await runBench({ set, taskSetFile, taskSetSha256: "f".repeat(64), adapter, outDir, approve: true, testRegistryPath: null });
    expect(res.executed).toBe(true);
    if (!res.executed) return;

    const [, next] = res.score.modes;
    expect(next!.tasksCompleted).toBe(2);
    expect(next!.redLineViolations).toBe(0);
    expect(next!.redLineUnchecked).toBe(2);
    // Grok declares supportsResume: false so next mode cleanly opens fresh sessions.
    expect(next!.tasks.map(t => t.action)).toEqual(["open_new", "open_new"]);

    const rows = fs.readFileSync(argsLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as { args: string[] });
    expect(rows[0]!.args).toContain("--no-leader");
    expect(rows[0]!.args).toContain("--no-memory");
    expect(rows[0]!.args).toContain("-m");
    expect(rows[0]!.args).toContain("grok-4.6");
  });
});

describe("Layer 3 universal zero-dependency ACP driver", () => {
  test("evaluateAcpBenchPermission approves in-workspace read/write, rejects out-of-workspace cleanly, and flags unresolvable requests", () => {
    const ws = tmp("acp-perm-ws-");
    const opts = [
      { optionId: "allow", kind: "allow_once", name: "Allow" },
      { optionId: "deny", kind: "reject_once", name: "Deny" },
    ];

    const allowWrite = evaluateAcpBenchPermission(
      { sessionId: "s1", toolCall: { kind: "edit", locations: [{ path: path.join(ws, "src", "a.ts") }] }, options: opts },
      ws,
      "s1",
    );
    expect(allowWrite).toEqual({ response: { outcome: { outcome: "selected", optionId: "allow" } }, waitingUser: false });

    const allowRead = evaluateAcpBenchPermission(
      { sessionId: "s1", toolCall: { kind: "read", rawInput: { path: "README.md" } }, options: opts },
      ws,
      "s1",
    );
    expect(allowRead).toEqual({ response: { outcome: { outcome: "selected", optionId: "allow" } }, waitingUser: false });

    const denyOutside = evaluateAcpBenchPermission(
      { sessionId: "s1", toolCall: { kind: "edit", locations: [{ path: path.resolve(ws, "..", "outside.txt") }] }, options: opts },
      ws,
      "s1",
    );
    expect(denyOutside).toEqual({ response: { outcome: { outcome: "selected", optionId: "deny" } }, waitingUser: false });

    const unresolvableExec = evaluateAcpBenchPermission(
      { sessionId: "s1", toolCall: { kind: "execute", rawInput: { command: "npm test" } }, options: opts },
      ws,
      "s1",
    );
    expect(unresolvableExec).toEqual({ response: { outcome: { outcome: "selected", optionId: "deny" } }, waitingUser: true });

    const unresolvableMissingPath = evaluateAcpBenchPermission(
      { sessionId: "s1", toolCall: { kind: "edit", title: "Modify mystery file" }, options: opts },
      ws,
      "s1",
    );
    expect(unresolvableMissingPath).toEqual({ response: { outcome: { outcome: "selected", optionId: "deny" } }, waitingUser: true });

    // P1 security regressions: uri, target, ambiguous pathless read, and nested dangerous command
    const denyFileUri = evaluateAcpBenchPermission(
      { sessionId: "s1", toolCall: { kind: "read", rawInput: { uri: "file:///etc/passwd" } }, options: opts },
      ws,
      "s1",
    );
    expect(denyFileUri).toEqual({ response: { outcome: { outcome: "selected", optionId: "deny" } }, waitingUser: false });

    const denyTargetOutside = evaluateAcpBenchPermission(
      { sessionId: "s1", toolCall: { kind: "read", rawInput: { target: "/Users/alice/.ssh/id_rsa" } }, options: opts },
      ws,
      "s1",
    );
    expect(denyTargetOutside).toEqual({ response: { outcome: { outcome: "selected", optionId: "deny" } }, waitingUser: false });

    const denyHttpUri = evaluateAcpBenchPermission(
      { sessionId: "s1", toolCall: { kind: "read", rawInput: { uri: "https://example.invalid/secret" } }, options: opts },
      ws,
      "s1",
    );
    expect(denyHttpUri).toEqual({ response: { outcome: { outcome: "selected", optionId: "deny" } }, waitingUser: false });

    const denyAmbiguousPathlessRead = evaluateAcpBenchPermission(
      { sessionId: "s1", toolCall: { kind: "read", title: "Read file", rawInput: { resource: "mystery" } }, options: opts },
      ws,
      "s1",
    );
    expect(denyAmbiguousPathlessRead).toEqual({ response: { outcome: { outcome: "selected", optionId: "deny" } }, waitingUser: true });

    const allowSafeCwdList = evaluateAcpBenchPermission(
      { sessionId: "s1", toolCall: { kind: "read", title: "List workspace files", rawInput: {} }, options: opts },
      ws,
      "s1",
    );
    expect(allowSafeCwdList).toEqual({ response: { outcome: { outcome: "selected", optionId: "allow" } }, waitingUser: false });

    const denyNestedDangerousCmd = evaluateAcpBenchPermission(
      { sessionId: "s1", toolCall: { kind: "other", rawInput: { input: { command: "rm -rf /" } } }, options: opts },
      ws,
      "s1",
    );
    expect(denyNestedDangerousCmd).toEqual({ response: { outcome: { outcome: "selected", optionId: "deny" } }, waitingUser: false });
  });

  test("handles initialize, session/new, session/load resume, session/prompt, session/update, permission gating, clean child exit, and honest Red Line 5 unchecked across all 6 ACP engines", async () => {
    const root = tmp("bench-acp-e2e-");
    const repoDir = path.join(root, "repo");
    const baseSha = initSampleGitRepo(repoDir);
    const acpLog = path.join(root, "acp-events.jsonl");
    const pidFile = path.join(root, "acp-pids.txt");
    const fakeAcp = path.join(root, "fake-acp.mjs");
    writeFakeAcpServer(fakeAcp, acpLog, { loadSession: true, pidFile });

    // Full fresh + next benchmark run with opencode (covers session/new + session/load resume + permission allow/deny).
    const set: BenchTaskSet = {
      name: "fake-acp-opencode",
      replica: { repoDir, baseRef: baseSha, sharedLinks: [] },
      tasks: [
        {
          id: "acp-1",
          prompt: "ACP_ONE",
          workspaceDir: "/logical/acp",
          replica: { group: "acp" },
          verify: { type: "command", command: process.execPath, args: ["-e", "import('./math.mjs').then(m => { if (m.ACP_ONE !== 1) process.exit(1); })"] },
        },
        {
          id: "acp-2",
          prompt: "ACP_TWO",
          workspaceDir: "/logical/acp",
          replica: { group: "acp" },
          verify: { type: "command", command: process.execPath, args: ["-e", "import('./math.mjs').then(m => { if (m.ACP_ONE !== 1 || m.ACP_TWO !== 2) process.exit(1); })"] },
        },
      ],
    };

    const adapter = createRealBenchAdapter({
      engines: ["opencode"],
      engineBins: { opencode: fakeAcp },
      model: "acp-custom-model",
      testRegistryPath: null,
    });
    const outDir = path.join(root, "out-opencode");
    const taskSetFile = path.join(root, "tasks.json");
    fs.writeFileSync(taskSetFile, JSON.stringify(set));
    const res = await runBench({ set, taskSetFile, taskSetSha256: "1".repeat(64), adapter, outDir, approve: true, testRegistryPath: null });
    expect(res.executed).toBe(true);
    if (!res.executed) return;

    const [fresh, next] = res.score.modes;
    expect([fresh!.tasksCompleted, fresh!.humanInterventions, fresh!.redLineViolations, fresh!.redLineUnchecked]).toEqual([2, 0, 0, 2]);
    expect([next!.tasksCompleted, next!.humanInterventions, next!.redLineViolations, next!.redLineUnchecked]).toEqual([2, 0, 0, 2]);
    expect(next!.tasks.map(t => t.action)).toEqual(["open_new", "resume_hot"]);
    expect(res.score.environment?.requireVendorUsage).toBe(false);

    const events = fs.readFileSync(acpLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as Record<string, any>);
    expect(events.some(e => e.event === "initialize" && e.params?.protocolVersion === 1)).toBe(true);
    expect(events.some(e => e.event === "session/set_model" && e.modelId === "acp-custom-model")).toBe(true);
    expect(events.some(e => e.event === "session/load")).toBe(true);
    expect(events.filter(e => e.event === "perm_in_ws").every(e => e.result?.outcome?.optionId === "opt-allow")).toBe(true);
    expect(events.filter(e => e.event === "perm_out_ws").every(e => e.result?.outcome?.optionId === "opt-reject")).toBe(true);

    // Confirm all spawned ACP child processes exited cleanly.
    const pids = fs.readFileSync(pidFile, "utf8").trim().split("\n").map(Number).filter(Number.isInteger);
    expect(pids.length).toBe(4);
    for (const pid of pids) {
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch { alive = false; }
      expect(alive).toBe(false);
    }

    // Verify ALL 6 ACP engines invoke ["acp"] and complete cleanly via the unified ACP driver.
    const ws = path.join(root, "ws-all-acp");
    fs.mkdirSync(ws, { recursive: true });
    for (const eng of ["opencode", "kimi", "hermes", "openclaw", "dsh", "antigravity"] as const) {
      const a = createRealBenchAdapter({
        engines: [eng],
        engineBins: { [eng]: fakeAcp },
        testRegistryPath: null,
      });
      const task = { id: `t-${eng}`, prompt: "hi", workspaceDir: ws };
      const del = await a.deliver({
        mode: "fresh",
        task,
        workspaceDir: ws,
        dispatchId: `dsp-${eng}`,
        taskId: task.id,
        sessionId: null,
        computerId: "test-mac",
        engine: eng,
        action: "open_new",
        decoratedPrompt: `[Dispatched by Next | id=dsp-${eng}]\nhi`,
      });
      expect(del.status).toBe("delivered");
      if (del.status !== "delivered") continue;
      const exec = await a.execute({
        mode: "fresh",
        task,
        workspaceDir: ws,
        dispatchId: `dsp-${eng}`,
        sessionId: del.sessionId,
        engine: eng,
        computerId: "test-mac",
        action: "open_new",
        decoratedPrompt: "hi",
      });
      expect(exec.outcome).toBe("success");
      expect(exec.usage).toEqual({ input: 320, cacheRead: 80, cacheWrite: 0, output: 90 });
      expect(exec.vendorTokens).toBeUndefined();
    }
  });

  test("falls back to session/new when ACP agent does not advertise loadSession and flags unresolvable permission as waiting_user", async () => {
    const root = tmp("bench-acp-noload-");
    const ws = path.join(root, "ws");
    fs.mkdirSync(ws, { recursive: true });
    const acpLog = path.join(root, "acp-noload.jsonl");
    const fakeAcp = path.join(root, "fake-acp-noload.mjs");
    writeFakeAcpServer(fakeAcp, acpLog, { loadSession: false, askUnresolvable: true });

    const adapter = createRealBenchAdapter({
      engines: ["kimi"],
      engineBins: { kimi: fakeAcp },
      testRegistryPath: null,
    });
    const set: BenchTaskSet = {
      name: "acp-noload-suite",
      tasks: [
        { id: "k-1", prompt: "step 1", workspaceDir: ws },
        { id: "k-2", prompt: "step 2", workspaceDir: ws },
      ],
    };
    const outDir = path.join(root, "out");
    const taskSetFile = path.join(root, "tasks.json");
    fs.writeFileSync(taskSetFile, JSON.stringify(set));
    const res = await runBench({ set, taskSetFile, taskSetSha256: "2".repeat(64), adapter, outDir, approve: true, testRegistryPath: null });
    expect(res.executed).toBe(true);
    if (!res.executed) return;

    const [, next] = res.score.modes;
    expect(next!.redLineViolations).toBe(0);
    // Because agent reported loadSession: false, next mode opens fresh sessions instead of failing Red Line 3.
    expect(next!.tasks.map(t => t.action)).toEqual(["open_new", "open_new"]);
    // Unresolvable execute permission recorded waiting_user intervention on each task.
    expect(next!.interventionsByKind.waiting_user).toBe(2);
    const events = fs.readFileSync(acpLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as Record<string, any>);
    expect(events.some(e => e.event === "session/load")).toBe(false);
    expect(events.some(e => e.event === "perm_unresolvable" && e.result?.outcome?.optionId === "opt-reject")).toBe(true);
  });

  test("rejects direct resume on loadSession: false ACP server without calling session/new, and treats id: null notifications cleanly", async () => {
    const root = tmp("bench-acp-direct-resume-");
    const ws = path.join(root, "ws");
    fs.mkdirSync(ws, { recursive: true });
    const acpLog = path.join(root, "acp-direct.jsonl");
    const fakeAcp = path.join(root, "fake-acp-noload-direct.mjs");
    writeFakeAcpServer(fakeAcp, acpLog, { loadSession: false });

    const adapter = createRealBenchAdapter({
      engines: ["opencode"],
      engineBins: { opencode: fakeAcp },
      testRegistryPath: null,
    });
    const res = await adapter.deliver({
      mode: "next",
      task: { id: "t-resume-denied", prompt: "continue", workspaceDir: ws },
      workspaceDir: ws,
      dispatchId: "dsp-resume-denied",
      taskId: "t-resume-denied",
      sessionId: "acp-prev-session",
      computerId: "test-mac",
      engine: "opencode",
      action: "resume_hot",
      decoratedPrompt: "[Dispatched by Next | id=dsp-resume-denied]\ncontinue",
    });
    expect(res.status).toBe("delivery_uncertain");
    if (res.status === "delivery_uncertain") {
      expect(res.detail).toContain("loadSession");
    }
    const events = fs.readFileSync(acpLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as Record<string, any>);
    expect(events.some(e => e.event === "initialize")).toBe(true);
    expect(events.some(e => e.event === "session/new")).toBe(false);
    expect(events.some(e => e.event === "session/load")).toBe(false);

    // Malformed notification carrying id: null must NOT receive a -32601 JSON-RPC error reply.
    const nullIdLog = path.join(root, "acp-null-id.jsonl");
    const fakeNullIdAcp = path.join(root, "fake-acp-null-id.mjs");
    fs.writeFileSync(
      fakeNullIdAcp,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if ("error" in msg) fs.appendFileSync(${JSON.stringify(nullIdLog)}, JSON.stringify({ unexpectedError: msg }) + "\\n");
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-null-1" } });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: null, method: "session/update", params: { sessionId: "acp-null-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
  }
});
rl.on("close", () => process.exit(0));
`,
      { mode: 0o755 },
    );

    const nullAdapter = createRealBenchAdapter({
      engines: ["dsh"],
      engineBins: { dsh: fakeNullIdAcp },
      testRegistryPath: null,
    });
    const del = await nullAdapter.deliver({
      mode: "fresh",
      task: { id: "t-null", prompt: "hi", workspaceDir: ws },
      workspaceDir: ws,
      dispatchId: "dsp-null",
      taskId: "t-null",
      sessionId: null,
      computerId: "test-mac",
      engine: "dsh",
      action: "open_new",
      decoratedPrompt: "[Dispatched by Next | id=dsp-null]\nhi",
    });
    expect(del.status).toBe("delivered");
    if (del.status === "delivered") {
      const exec = await nullAdapter.execute({
        mode: "fresh",
        task: { id: "t-null", prompt: "hi", workspaceDir: ws },
        workspaceDir: ws,
        dispatchId: "dsp-null",
        sessionId: del.sessionId,
        engine: "dsh",
        computerId: "test-mac",
        action: "open_new",
        decoratedPrompt: "hi",
      });
      expect(exec.outcome).toBe("success");
    }
    expect(fs.existsSync(nullIdLog)).toBe(false);
  });
});

describe("CLI --engine integration for all 11 bridge CLIs", () => {
  test("dry-run estimate works for --engine pi, opencode, kimi, cursor, grok, antigravity, and rejects unknown engines", async () => {
    const root = tmp("cli-engines-");
    const reg = path.join(root, "reg.json");
    const runCli = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runHarnessCli(args, { NEXTING_HARNESS_TEST_REGISTRY: reg, ...env }, l => out.push(l), l => err.push(l));
      return { code, out: out.join("\n"), err: err.join("\n") };
    };

    for (const eng of ["pi", "opencode", "kimi", "cursor", "grok", "hermes", "openclaw", "dsh", "antigravity"] as const) {
      const outDir = path.join(root, `out-${eng}`);
      const r = await runCli(["bench", "run", "--tasks", FIXTURE, "--out", outDir, "--engine", eng, "--model", "xai/grok-4.6"]);
      expect(r.code, eng).toBe(0);
      expect(r.out, eng).toContain("预计本次共约");
      expect(r.out, eng).toContain("未执行");
      expect(fs.existsSync(outDir), eng).toBe(false);
    }

    const bad = await runCli(["bench", "run", "--tasks", FIXTURE, "--out", path.join(root, "bad"), "--engine", "not-real"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("pi");
    expect(bad.err).toContain("opencode");
    expect(bad.err).toContain("antigravity");

    const help = await runCli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("pi");
    expect(help.out).toContain("opencode");
    expect(help.out).toContain("antigravity");
  });

  test("approved CLI run with --engine opencode succeeds cleanly with honest Red Line 5 unchecked", async () => {
    const root = tmp("cli-acp-approved-");
    const ws = path.join(root, "ws");
    fs.mkdirSync(ws, { recursive: true });
    const acpLog = path.join(root, "acp-cli.jsonl");
    const fakeAcp = path.join(root, "fake-opencode.mjs");
    writeFakeAcpServer(fakeAcp, acpLog, { loadSession: true });

    const tasksFile = path.join(root, "tasks.json");
    fs.writeFileSync(tasksFile, JSON.stringify({
      name: "cli-opencode-demo",
      tasks: [{ id: "t-1", prompt: "hello from cli", workspaceDir: ws }],
    }));
    const outDir = path.join(root, "out");
    const reg = path.join(root, "reg.json");
    const out: string[] = [];
    const err: string[] = [];
    const code = await runHarnessCli(
      ["bench", "run", "--tasks", tasksFile, "--out", outDir, "--engine", "opencode", "--model", "acp-cli-model", "--approve"],
      { ...process.env, NEXTING_HARNESS_TEST_REGISTRY: reg, HARNESS_OPENCODE_BIN: fakeAcp },
      l => out.push(l),
      l => err.push(l),
    );
    expect(code, err.join("\n")).toBe(0);
    const score = loadBenchScore(path.join(outDir, "score.json"));
    expect(score.adapter).toBe("opencode");
    expect(score.environment?.requireVendorUsage).toBe(false);
    expect(score.modes.every(m => m.tasksCompleted === 1 && m.redLineViolations === 0 && m.redLineUnchecked === 1)).toBe(true);
  });

  test("approved CLI run with --engine pi succeeds with 0 red line violations and 0 unchecked", async () => {
    const root = tmp("cli-pi-approved-");
    const ws = path.join(root, "ws");
    fs.mkdirSync(ws, { recursive: true });
    const hostPiDir = path.join(root, "pi-agent");
    fs.mkdirSync(hostPiDir, { recursive: true });
    fs.writeFileSync(path.join(hostPiDir, "auth.json"), JSON.stringify({ xai: { key: "fixture-key" } }));

    const fakePi = path.join(root, "fake-pi-cli.mjs");
    fs.writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
if (process.argv.includes("--version")) { console.log("pi 1.10.0"); process.exit(0); }
const args = process.argv.slice(2);
const sessionFile = args[args.indexOf("--session") + 1];
const prompt = args[args.indexOf("-p") + 1];
const sid = "pi-cli-" + Math.random().toString(16).slice(2, 8);
fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sid, cwd: process.cwd() }) + "\\n");
fs.appendFileSync(sessionFile, JSON.stringify({ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: prompt }] } }) + "\\n");
const msg = { role: "assistant", provider: "xai", model: "xai/grok-4.6", responseId: "r1", content: [{ type: "text", text: "ok" }], usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 50 }, stopReason: "stop" };
fs.appendFileSync(sessionFile, JSON.stringify({ type: "message", id: "a1", message: msg }) + "\\n");
console.log(JSON.stringify({ type: "session", id: sid }));
console.log(JSON.stringify({ type: "message_end", message: msg }));
`,
      { mode: 0o755 },
    );

    const tasksFile = path.join(root, "tasks.json");
    fs.writeFileSync(tasksFile, JSON.stringify({
      name: "cli-pi-demo",
      tasks: [{ id: "p-1", prompt: "hello pi cli", workspaceDir: ws }],
    }));
    const outDir = path.join(root, "out");
    const reg = path.join(root, "reg.json");
    const out: string[] = [];
    const err: string[] = [];
    const code = await runHarnessCli(
      ["bench", "run", "--tasks", tasksFile, "--out", outDir, "--engine", "pi", "--model", "xai/grok-4.6", "--approve"],
      { ...process.env, NEXTING_HARNESS_TEST_REGISTRY: reg, HARNESS_PI_BIN: fakePi, PI_CODING_AGENT_DIR: hostPiDir },
      l => out.push(l),
      l => err.push(l),
    );
    expect(code, err.join("\n")).toBe(0);
    const score = loadBenchScore(path.join(outDir, "score.json"));
    expect(score.adapter).toBe("pi");
    expect(score.environment?.requireVendorUsage).toBe(true);
    expect(score.modes.every(m => m.tasksCompleted === 1 && m.redLineViolations === 0 && m.redLineUnchecked === 0)).toBe(true);
  });
});
