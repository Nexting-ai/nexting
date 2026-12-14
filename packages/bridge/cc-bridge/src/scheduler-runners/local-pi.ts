import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCli } from "../cli-paths.js";
import { loopbackHttpOrigin } from "../engine-egress.js";
import { byokRedactor } from "../scheduler/index.js";
import { engineEnvironment, shortText, spawnPortableChild, terminateChildTree, validateStepWorkdir, waitForProcessGroupExit } from "./cli-runner.js";
import { quotaModel, reportedUsage, type StepRunEvent, type StepRunHandle, type StepRunnerDeps, type StepRunOptions, type StepRunResult } from "./types.js";

// This is a separate no-tools, loopback-only execution path. It must never
// clear the normal Pi ACP network gate or supply a route for managed BYOK.
const sandbox = "/usr/bin/sandbox-exec";
const localName = /(?:^|[._-])(?:local|localhost|ollama|mlx|lm[._-]?studio|llama[._-](?:cpp|server))(?:[._-]|$)/i;
const id = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function privateConfig(file: string): Record<string, unknown> {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0 || info.size > 256 * 1024) return {};
    const value: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
    return record(value) ? value : {};
  } finally { fs.closeSync(fd); }
}

function localProfile(deps: StepRunnerDeps) {
  if ((deps.platform ?? process.platform) !== "darwin" || deps.managedByok || !fs.existsSync(sandbox)) return;
  const env = deps.env ?? process.env;
  const agent = env.PI_CODING_AGENT_DIR || path.join(env.HOME || os.homedir(), ".pi", "agent");
  if (!path.isAbsolute(agent)) return;
  try {
    const settings = privateConfig(path.join(agent, "settings.json"));
    const { defaultProvider: provider, defaultModel: model } = settings;
    if (typeof provider !== "string" || !id.test(provider) || !localName.test(provider) ||
        typeof model !== "string" || !id.test(model)) return;
    const { providers } = privateConfig(path.join(agent, "models.json"));
    if (!record(providers) || !Object.hasOwn(providers, provider)) return;
    const selected = providers[provider];
    if (!record(selected) || selected.api !== "openai-completions" ||
        selected.headers || selected.modelOverrides || !Array.isArray(selected.models)) return;
    const matches = selected.models.filter(item => record(item) && item.id === model);
    if (matches.length !== 1 || matches[0].api || matches[0].baseUrl || matches[0].headers) return;
    const { baseUrl, apiKey } = selected;
    if (typeof baseUrl !== "string" || !baseUrl.endsWith("/v1") ||
        !loopbackHttpOrigin(baseUrl.slice(0, -3))) return;
    // Never run a key command or resolve a name supplied by a project.
    if (typeof apiKey !== "string" || !/^[a-zA-Z0-9._~-]{1,2048}$/.test(apiKey)) return;
    const cli = (deps.resolveCliImpl ?? resolveCli)("pi", deps.cliContext ?? { env }).path;
    if (!path.isAbsolute(cli)) return;
    return { cli, provider, model, baseUrl, apiKey, port: baseUrl.slice(baseUrl.lastIndexOf(":") + 1, -3) };
  } catch { return; }
}

export function localPiAvailable(): boolean {
  return !!localProfile({});
}

function seatbelt(dir: string, port: string): string {
  if (/[\0\r\n]/.test(dir)) throw new Error("invalid_sandbox_path");
  return '(version 1) (allow default) (deny network*) (allow network-outbound (remote tcp "localhost:' + port +
    '")) (deny file-write*) (allow file-write* (literal "/dev/null") (subpath ' + JSON.stringify(dir) + '))';
}

type Profile = NonNullable<ReturnType<typeof localProfile>>;

function response(output: string, profile: Profile, exit: number | null): StepRunResult {
  let assistant: Record<string, unknown> | undefined;
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const event: unknown = JSON.parse(line);
    if (!record(event)) throw new Error("pi_invalid_message");
    if (event.type === "tool_execution_start") return { kind: "error", text: "pi_unexpected_tool" };
    if (event.type === "message_end" && record(event.message) && event.message.role === "assistant") {
      if (assistant) return { kind: "error", text: "pi_unexpected_turn", usageIncomplete: true };
      assistant = event.message;
    }
  }
  if (!assistant) return { kind: "error", text: "pi_no_response" };
  if (assistant.provider !== profile.provider || assistant.model !== profile.model) {
    return { kind: "error", text: "pi_model_unconfirmed", usageIncomplete: true };
  }
  const u = assistant.usage;
  const receipt = record(u) ? reportedUsage(u.input, u.output, u.cacheRead, u.cacheWrite) : { usage: null };
  if (exit !== 0 || assistant.errorMessage || assistant.stopReason !== "stop") {
    const offline = typeof assistant.errorMessage === "string" && /ECONNREFUSED|connection refused/i.test(assistant.errorMessage);
    return { kind: "error", text: offline ? "pi_local_service_unavailable" : "pi_local_request_failed", ...receipt };
  }
  const text = Array.isArray(assistant.content) ? assistant.content.flatMap(part =>
    record(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("").trim() : "";
  if (!text) return { kind: "error", text: "pi_empty_response", ...receipt };
  return { kind: "done", text: byokRedactor(profile.apiKey)(text), ...receipt, costUsd: null };
}

export function tryLocalPiStep(
  options: StepRunOptions, onEvent: (event: StepRunEvent) => void, deps: StepRunnerDeps,
): StepRunHandle | undefined {
  if (options.engine !== "pi" || !options.direct || !options.readOnly || options.billing?.type === "byok") return;
  const profile = localProfile(deps);
  if (!profile) return;
  const failure = (text: string): StepRunHandle => ({ done: Promise.resolve({ kind: "error", text }), stop() {} });
  if (options.model && options.model !== profile.model) return failure("pi_model_unconfirmed");
  let dir: string | undefined;
  try {
    validateStepWorkdir(options.cwd, { requireExists: !deps.spawnImpl, allowedScratchRoot: deps.allowedScratchRoot,
      scratchDir: options.scratchDir, allowedRoots: deps.allowedRoots });
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexting-pi-")));
    const work = path.join(dir, "work");
    fs.mkdirSync(work, { mode: 0o700 });
    const { provider, model, apiKey, baseUrl, cli, port } = profile;
    const env = {
      ...engineEnvironment("pi", deps.env ?? process.env, false),
      TMPDIR: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_TELEMETRY: "0",
      NEXTING_ENGINE_EGRESS: "direct", NEXTING_PI_LOCAL_KEY: apiKey,
    };
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
      defaultProvider: provider, defaultModel: model, enabledModels: [provider + "/" + model],
      retry: { enabled: false }, defaultTools: [],
    }), { mode: 0o600, flag: "wx" });
    fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({ providers: {
      [provider]: { baseUrl, api: "openai-completions", apiKey: "$NEXTING_PI_LOCAL_KEY", models: [{ id: model, name: model }] },
    } }), { mode: 0o600, flag: "wx" });
    const args = ["-p", seatbelt(dir, port), cli, "--no-session", "--no-tools", "--no-extensions", "--no-mcp",
      "--no-skills", "--no-prompt-templates", "--no-context-files", "--mode", "json", "--provider", provider, "--model", model, "--print"];
    const { child, detachedGroup } = spawnPortableChild(sandbox, args, work, env, deps);
    let output = "", stopped = false, overflow = false;
    const stop = () => { stopped = true; terminateChildTree(child, "SIGKILL", detachedGroup); };
    const closed = new Promise<number | null>(resolve => {
      child.on("error", () => resolve(null));
      child.once("close", resolve);
      child.stderr?.resume();
      child.stdin?.on("error", () => {});
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        if (stopped) return;
        if (output.length + chunk.length > 8 * 1024 * 1024) { overflow = true; stop(); return; }
        output += chunk;
      });
      child.stdin?.end(options.prompt);
    });
    const cleanupDir = dir;
    const done = closed.then(async (exit): Promise<StepRunResult> => {
      await waitForProcessGroupExit(child, detachedGroup);
      if (stopped) return { kind: "error", text: overflow ? "pi_output_too_large" : "cancelled" };
      const result = response(output, profile, exit);
      if (result.kind === "done") {
        const selected = quotaModel(provider, model);
        if (selected) deps.observeQuotaModels?.([selected]);
        onEvent({ kind: "text", text: shortText(result.text) });
      }
      return result;
    }).catch((error): StepRunResult => ({ kind: "error", text: error instanceof Error && error.message === "process_group_linger"
      ? error.message : "pi_invalid_response" }))
      .finally(() => fs.rmSync(cleanupDir, { recursive: true, force: true, maxRetries: 2 }));
    return { done, stop };
  } catch {
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    return failure("pi_launch_failed");
  }
}
