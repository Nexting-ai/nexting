import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { byokRedactor } from "../scheduler/index.js";
import { directSandbox } from "./direct-sandbox.js";
import { engineEnvironment, prepareEngineLaunch, spawnPortableChild, terminateChildTree, validateStepWorkdir, waitForProcessGroupExit } from "./cli-runner.js";
import type { StepRunHandle, StepRunOptions, StepRunResult, StepRunnerDeps } from "./types.js";

function readProfile(file: string, optional = false) {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (err) {
    if (optional && (err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 2_000_000 || stat.uid !== process.getuid?.() || (stat.mode & 0o022)) {
      throw Error("openclaw_config_unavailable");
    }
    const value = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("openclaw_config_invalid");
    return value;
  } finally { fs.closeSync(fd); }
}

// OpenClaw ACP delegates to a gateway outside the child sandbox. For direct
// answers use an embedded, tool-free session with one explicit payer instead.
function pinnedProvider(env: NodeJS.ProcessEnv) {
  const root = env.OPENCLAW_STATE_DIR || path.join(env.OPENCLAW_HOME || env.HOME || os.homedir(), ".openclaw");
  const config = env.OPENCLAW_CONFIG_PATH || path.join(root, "openclaw.json");
  if (!path.isAbsolute(root) || !path.isAbsolute(config) || env.OPENCLAW_PROFILE || env.OPENCLAW_AGENT_DIR) {
    throw Error("account_ambiguous");
  }
  const data = readProfile(config);
  const defaults = data.agents?.defaults;
  const list = data.agents?.list ?? [];
  const agent = list[0];
  const agentId = agent?.id ?? "main";
  const model = agent?.model ?? defaults?.model;
  const primary = typeof model === "string" ? model : model?.primary;
  const parts = typeof primary === "string" && /^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9][a-zA-Z0-9_.:/@+~-]*)$/.exec(primary);
  const fallback = (v: unknown) => v != null && (!Array.isArray(v) || v.length > 0);
  if (!parts || !Array.isArray(list) || list.length > 1 || agent?.agentDir || typeof agentId !== "string" ||
      !/^[a-zA-Z0-9_-]+$/.test(agentId) || fallback(model?.fallbacks) || fallback(defaults?.model?.fallbacks) ||
      fallback(defaults?.fallbacks) || fallback(agent?.fallbacks)) throw Error("account_ambiguous");

  const [, id, name] = parts;
  const auth = readProfile(path.join(root, "agents", agentId, "agent", "auth-profiles.json"), true);
  if (fallback(data.auth?.order?.[id]) || fallback(auth?.order?.[id])) throw Error("account_ambiguous");
  for (const profiles of [data.auth?.profiles, auth?.profiles]) {
    if (profiles == null) continue;
    if (typeof profiles !== "object" || Array.isArray(profiles) || Object.values(profiles).some(p =>
      !p || typeof p !== "object" || !("provider" in p) || typeof p.provider !== "string" || p.provider === id)) {
      throw Error("account_ambiguous");
    }
  }
  const provider = data.models?.providers?.[id];
  const baseUrl = provider?.baseUrl ?? provider?.baseURL;
  if (!provider || typeof provider.apiKey !== "string" || !/^[!-~]{1,4096}$/.test(provider.apiKey) ||
      provider.apiKey.includes("$") || provider.apiKey.startsWith("!") || provider.headers || provider.auth ||
      provider.authHeader !== undefined || typeof baseUrl !== "string" || typeof provider.api !== "string" ||
      !/^[a-z0-9-]+$/.test(provider.api) || !Array.isArray(provider.models)) throw Error("openclaw_provider_unconfirmed");
  const models = provider.models.filter((m: { id?: unknown }) => m?.id === name);
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      models.length !== 1 || models[0].headers || models[0].baseUrl || models[0].baseURL ||
      (models[0].api && models[0].api !== provider.api)) throw Error("openclaw_provider_unconfirmed");
  return { primary, id, name, baseUrl, api: provider.api as string, key: provider.apiKey as string };
}

// OpenClaw omits zero-valued counters in aggregate usage. Its "total"
// can refer to just the most recent context. A last-call sample is a lower
// bound when the aggregate is unavailable. Never add these sources together.
function usageReceipt(meta: { usage?: unknown; lastCallUsage?: unknown }) {
  const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
  for (const raw of [meta.usage, meta.lastCallUsage]) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    const keys = ["input", "output", "cacheRead", "cacheWrite"] as const;
    if (keys.some(k => row[k] !== undefined && count(row[k]) === undefined)) continue;
    const usage = { input: count(row.input) ?? 0, output: count(row.output) ?? 0,
      cacheRead: count(row.cacheRead) ?? 0, cacheWrite: count(row.cacheWrite) ?? 0 };
    if (!keys.some(k => usage[k] > 0)) continue;
    const partial = raw !== meta.usage || (count(row.input) === undefined && usage.cacheRead === 0) || !usage.output;
    return { usage, ...(partial ? { usageIncomplete: true as const } : {}) };
  }
  return { usage: null, usageIncomplete: true as const };
}

function parseResult(output: string, pin: ReturnType<typeof pinnedProvider>): StepRunResult {
  const body = JSON.parse(output);
  const meta = body.meta?.agentMeta;
  if (!meta || meta.provider !== pin.id || meta.model !== pin.name || meta.fallbackAttempts?.length) {
    return { kind: "error", text: "openclaw_result_unverified" };
  }
  const receipt = usageReceipt(meta);
  if (body.meta.error || body.meta.aborted || !Array.isArray(body.payloads) ||
      body.payloads.some((p: { isError?: boolean }) => p?.isError)) {
    return { kind: "error", text: "openclaw_execution_failed", ...receipt };
  }
  const text = body.payloads.map((p: { text?: unknown }) => typeof p?.text === "string" ? p.text : "").join("").trim();
  if (!text) return { kind: "error", text: "empty_response", ...receipt };
  return { kind: "done", text: byokRedactor(pin.key)(text), costUsd: null, ...receipt };
}

export function runDirectOpenClaw(options: StepRunOptions, deps: StepRunnerDeps): StepRunHandle {
  const fail = (text: string): StepRunHandle => ({ done: Promise.resolve({ kind: "down", text }), stop() {} });
  if (!options.direct || options.engine !== "openclaw" || !options.readOnly || deps.managedByok || options.billing?.type === "byok") {
    return fail("direct_confinement_unavailable");
  }
  const launch = prepareEngineLaunch("openclaw", deps);
  if (!launch.ok) return { done: Promise.resolve(launch.event), stop() {} };
  let pin: ReturnType<typeof pinnedProvider>;
  try { pin = pinnedProvider(deps.env ?? process.env); }
  catch (err) { return fail(err instanceof Error && err.message === "account_ambiguous" ? err.message : "openclaw_provider_unconfirmed"); }
  const { id, name, primary } = pin;
  if (options.model && options.model !== name && options.model !== primary) return fail("openclaw_model_unconfirmed");
  let box: ReturnType<typeof directSandbox> | undefined;
  try {
    const cwd = validateStepWorkdir(options.cwd, { allowedRoots: deps.allowedRoots, allowedScratchRoot: deps.allowedScratchRoot,
      requireExists: true, scratchDir: options.scratchDir });
    const base = engineEnvironment("openclaw", launch.env, false);
    for (const key of Object.keys(base)) if (key.startsWith("XDG_")) delete base[key];
    const sandbox = box = directSandbox("openclaw", cwd, base);
    const state = path.join(box.scratch, "state");
    const workspace = path.join(box.scratch, "workspace");
    const file = path.join(state, "openclaw.json");
    fs.mkdirSync(state, { mode: 0o700 });
    fs.mkdirSync(workspace, { mode: 0o700 });
    const model = { primary, fallbacks: [] };
    const config = {
      models: { mode: "replace", providers: { [id]: {
        baseUrl: pin.baseUrl, api: pin.api, apiKey: "${NEXTING_EMBEDDED_KEY}",
        models: [{ id: name, name }],
      } } },
      agents: { defaults: { workspace, model, skipBootstrap: true }, list: [{ id: "main", default: true, workspace, model }] },
      tools: { deny: ["*"] }, gateway: { mode: "local" },
    };
    fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600, flag: "wx" });
    const env = { ...box.env, HOME: box.scratch, USERPROFILE: box.scratch, OPENCLAW_HOME: box.scratch,
      XDG_CONFIG_HOME: path.join(box.scratch, "config"), XDG_STATE_HOME: state,
      XDG_DATA_HOME: path.join(box.scratch, "data"), XDG_CACHE_HOME: path.join(box.scratch, "cache"),
      OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: file, NEXTING_EMBEDDED_KEY: pin.key };
    const prompt = path.join(box.scratch, "question.txt");
    fs.writeFileSync(prompt, options.prompt, { mode: 0o600, flag: "wx" });
    const args = [...box.args, launch.path, "agent", "--local", "--agent", "main", "--session-key", "agent:main:" + randomUUID(),
      "--model", primary, "--message-file", prompt, "--timeout", "90", "--json"];
    const { child, detachedGroup } = spawnPortableChild(box.bin, args, workspace, env, deps);
    let failure = "", output = "", stderr = "", exited = false;
    let kill: NodeJS.Timeout | undefined;
    const stop = (reason: string) => {
      if (failure || exited) return;
      failure = reason;
      terminateChildTree(child, "SIGTERM", detachedGroup);
      kill = setTimeout(() => terminateChildTree(child, "SIGKILL", detachedGroup), 1500);
      kill.unref();
    };
    const done = new Promise<StepRunResult>(resolve => {
      const timeout = setTimeout(() => stop("openclaw_timeout"), 105_000);
      child.stdin?.on("error", () => {}).end();
      child.stdout?.on("error", () => stop("openclaw_output_failed"));
      child.stderr?.on("error", () => stop("openclaw_output_failed"));
      child.stdout?.setEncoding("utf8").on("data", part => {
        if (output.length + part.length > 2_000_000) stop("openclaw_output_limit");
        else output += part;
      });
      child.stderr?.setEncoding("utf8").on("data", part => { stderr = (stderr + part).slice(-8192); });
      child.once("error", () => { failure ||= "openclaw_start_failed"; });
      child.once("close", async code => {
        exited = true;
        clearTimeout(timeout);
        clearTimeout(kill);
        try { await waitForProcessGroupExit(child, detachedGroup); }
        catch { failure = "process_group_linger"; }
        if (failure || code !== 0) {
          const reason = /endpoint that is currently closed|EndpointNotOpen/i.test(stderr)
            ? "provider_endpoint_unavailable" : "openclaw_execution_failed";
          return resolve({ kind: "error", text: failure || reason });
        }
        try { resolve(parseResult(output, pin)); }
        catch { resolve({ kind: "error", text: "openclaw_result_invalid" }); }
      });
    });
    return { done: done.finally(sandbox.dispose), stop: () => stop("cancelled") };
  } catch { box?.dispose(); return fail("direct_confinement_unavailable"); }
}
