import fs from "node:fs";
import path from "node:path";
import { ByokError, byokBillingRoute, byokRedactor, isByokEngine, sameBillingRoute, type ByokSelection, type ByokStore } from "../scheduler/index.js";
import type { StepRunEvent, StepRunHandle, StepRunOptions } from "./types.js";

export type ByokRunner = { store: ByokStore; directory: string };
export type ManagedByokLaunch = {
  env: NodeJS.ProcessEnv;
  redact: (text: string) => string;
  expectedModel?: string;
  codexCliConfig?: string[];
};

const providerId = "nexting-byok";
const keyVariable = "NEXTING_BYOK_API_KEY";
const modelApis: Record<string, string> = {
  anthropic: "anthropic-messages",
  openai: "openai-responses",
  google: "google-generative-ai",
};
const openCodePackages: Record<string, string> = {
  anthropic: "@ai-sdk/anthropic",
  openai: "@ai-sdk/openai",
  google: "@ai-sdk/google",
};

function prepareProfile(options: StepRunOptions, selection: ByokSelection, secret: string, home: string): ManagedByokLaunch {
  const engine = options.engine;
  const provider = selection.provider;
  const baseUrl = selection.account?.baseUrl ?? "";
  const model = selection.model ?? options.model;
  const configHome = path.join(home, "config");
  const dataHome = path.join(home, "data");
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: dataHome,
    XDG_CACHE_HOME: path.join(home, "cache"),
    XDG_STATE_HOME: path.join(home, "state"),
    XDG_RUNTIME_DIR: undefined,
  };
  const write = (file: string, content: unknown) => fs.writeFileSync(path.join(home, file),
    typeof content === "string" ? content : JSON.stringify(content), { mode: 0o600, flag: "wx" });

  if (engine === "cc") {
    Object.assign(env, {
      CLAUDE_CONFIG_DIR: home, ANTHROPIC_API_KEY: secret, ANTHROPIC_BASE_URL: baseUrl,
      DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
  } else if (engine === "codex") {
    Object.assign(env, { CODEX_HOME: home, CODEX_API_KEY: secret, OPENAI_BASE_URL: baseUrl });
    const codexCliConfig = [
      "-c", "model_provider=\"openai\"",
      "-c", "openai_base_url=" + JSON.stringify(baseUrl),
      "-c", "mcp_servers={}",
      "-c", "forced_login_method=\"api\"",
    ];
    write("config.toml", [
      'forced_login_method = "api"',
      'model_provider = "openai"',
      "openai_base_url = " + JSON.stringify(baseUrl),
      "[shell_environment_policy]",
      'inherit = "none"',
      'exclude = ["CODEX_API_KEY", "OPENAI_API_KEY"]',
      "",
    ].join("\n"));
    return { env, redact: byokRedactor(secret), codexCliConfig };
  } else if (engine === "cursor") {
    env.CURSOR_API_KEY = secret;
  } else if (engine === "grok") {
    Object.assign(env, { GROK_HOME: home, XAI_API_KEY: secret });
  } else if (engine === "kimi") {
    Object.assign(env, {
      KIMI_CODE_HOME: home, KIMI_MODEL_NAME: model, KIMI_MODEL_API_KEY: secret,
      KIMI_MODEL_BASE_URL: baseUrl, KIMI_MODEL_PROVIDER_TYPE: "kimi", KIMI_DISABLE_TELEMETRY: "1",
    });
    return { env, redact: byokRedactor(secret), expectedModel: "__kimi_env_model__" };
  } else if (engine === "dsh") {
    env.DSH_HOME = home;
    const route = provider === "deepseek" ? "deepseek-official" : providerId;
    const config = { provider: route, model };
    const patches: { id: string; config: unknown }[] = [
      { id: "acp", config },
      { id: "agent-default-model", config },
    ];
    if (provider === "deepseek") {
      Object.assign(env, { DEEPSEEK_API_KEY: secret, DEEPSEEK_BASE_URL: baseUrl });
    } else {
      env[keyVariable] = secret;
      patches.push({ id: "llm-pi-ai", config: { providers: { [providerId]: {
        api: modelApis[provider] ?? "openai-completions",
        apiKeyEnv: keyVariable, baseURL: baseUrl, models: [{ id: model }],
      } } } });
    }
    // DSH's ACP profile has its own startup model. A generic default would
    // leave ACP on the shipped route even when a different provider is bound.
    write("cordis.patch.yml", patches);
    return { env, redact: byokRedactor(secret), expectedModel: JSON.stringify([route, model]) };
  } else if (engine === "pi" || engine === "opencode") {
    env[keyVariable] = secret;
    const expectedModel = providerId + "/" + model;
    if (engine === "pi") {
      Object.assign(env, { PI_CODING_AGENT_DIR: home, PI_OFFLINE: "1", PI_TELEMETRY: "0" });
      write("settings.json", {
        defaultProvider: providerId, defaultModel: model, enabledModels: [expectedModel],
        defaultTools: options.readOnly ? ["read", "grep", "find", "ls"] : ["read", "grep", "find", "ls", "write", "edit"],
      });
      write("models.json", { providers: {
        [providerId]: {
          baseUrl, api: modelApis[provider] ?? "openai-completions",
          apiKey: "$" + keyVariable, models: [{ id: model }],
        },
      } });
    } else {
      Object.assign(env, {
        OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_DISABLE_EXTERNAL_SKILLS: "true",
        OPENCODE_DISABLE_LSP_DOWNLOAD: "true", OPENCODE_DISABLE_AUTOUPDATE: "true",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          model: expectedModel, small_model: expectedModel, enabled_providers: [providerId],
          plugin: [], mcp: {},
          permission: { bash: "deny", external_directory: "deny", webfetch: "deny", websearch: "deny" },
          provider: { [providerId]: {
            npm: openCodePackages[provider] ?? "@ai-sdk/openai-compatible", name: "Scheduler BYOK",
            options: { baseURL: baseUrl, apiKey: "{env:" + keyVariable + "}" },
            models: { [model!]: { name: model } },
          } },
        }),
      });
    }
    return { env, redact: byokRedactor(secret), expectedModel };
  }
  return { env, redact: byokRedactor(secret) };
}

const result = (text: string): StepRunEvent => ({ kind: "error", text });
const failure = (text: string): StepRunHandle => ({ done: Promise.resolve(result(text)), stop() {} });

function sanitizeEvent(event: StepRunEvent, redact: ManagedByokLaunch["redact"]): StepRunEvent {
  if (event.kind === "usage_started") {
    return { ...event, nativeSessionId: redact(event.nativeSessionId) };
  }
  if (event.kind === "quota") return event;
  const safe = { ...event, text: redact(event.text) };
  if (safe.kind === "error" && safe.text.includes("byok_model_unconfirmed")) safe.text = "byok_model_unconfirmed";
  if ("nativeSessionId" in safe && typeof safe.nativeSessionId === "string") safe.nativeSessionId = redact(safe.nativeSessionId);
  if (safe.kind === "limit") return { ...safe, kind: "error", text: "byok_quota_exhausted" };
  if (safe.kind === "down" || (safe.kind === "error" && /\b(?:401|403|unauthorized|unauthenticated|invalid.{0,12}api.?key)\b/i.test(safe.text))) {
    const authFailed = /\b(?:401|403)\b|auth|api.?key|login|credential/i.test(safe.text);
    return { ...safe, kind: "error", text: authFailed ? "byok_authentication_failed" : "byok_runner_unavailable" };
  }
  return safe;
}

export function runWithManagedByok(
  byok: ByokRunner,
  options: StepRunOptions,
  onEvent: (event: StepRunEvent) => void,
  run: (options: StepRunOptions, onEvent: (event: StepRunEvent) => void, managed?: ManagedByokLaunch) => StepRunHandle,
): StepRunHandle {
  if (!isByokEngine(options.engine)) return run(options, onEvent);
  let selection: ByokSelection | null;
  try { selection = byok.store.selection(options.engine); }
  catch { return failure("byok_state_unavailable"); }
  const route = byokBillingRoute(selection);
  if (options.billing && !sameBillingRoute(options.billing, route)) return failure("byok_account_changed");
  if (!selection) return run(options, onEvent);
  if (!selection.account) return failure("byok_key_missing");

  let home: string | undefined;
  const cleanup = () => {
    if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 2 });
  };
  try {
    const key = byok.store.key(selection.account);
    fs.mkdirSync(byok.directory, { recursive: true, mode: 0o700 });
    home = fs.mkdtempSync(path.join(byok.directory, "run-"));
    const normalized = { ...options, ...(selection.model ? { model: selection.model } : {}) };
    const managed = prepareProfile(normalized, selection, key, home);
    const current = byokBillingRoute(byok.store.selection(options.engine));
    if (!sameBillingRoute(route, current)) {
      throw new ByokError("byok_account_changed");
    }
    const handle = run(normalized, event => {
      // Subscription window events can belong to the vendor's interactive
      // account. Managed reads use the selected provider and the same revision.
      if (event.kind !== "quota") onEvent(sanitizeEvent(event, managed.redact));
    }, managed);
    return {
      stop: () => handle.stop(),
      done: handle.done.then(event => sanitizeEvent(event, managed.redact), error =>
        result(error instanceof Error && error.message.includes("process_group_linger")
          ? "process_group_linger" : "byok_runner_unavailable"))
        .finally(cleanup),
    };
  } catch (error) {
    cleanup();
    return failure(error instanceof ByokError ? error.message : "byok_runner_unavailable");
  }
}
