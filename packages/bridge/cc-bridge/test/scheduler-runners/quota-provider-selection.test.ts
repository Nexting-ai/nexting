import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Response } from "undici";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createLocalQuotaSources } from "../../src/scheduler-runners/quota-readers.js";

let home: string;
beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), "quota-selection-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

function save(relative: string, config: unknown) {
  const file = path.join(home, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
}

function fixture(env: NodeJS.ProcessEnv = {}) {
  const request = vi.fn(async () => Response.json({ balance_infos: [{ currency: "USD", total_balance: "2.00" }] }));
  const sources = createLocalQuotaSources({ home, cwd: home, env, fetchImpl: request });
  return { sources, request };
}

const headless = { dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"] } } };

test("DSH only uses its shipped headless default with a matching credential", async () => {
  const { sources, request } = fixture();
  save(".dsh/profiles/headless/package.json", headless);
  save(".dsh/profiles/headless/cordis.yml", []);
  save(".dsh/profiles/headless/cordis.patch.yml", []);
  save(".dsh/.credentials.yaml", { refs: { OTHER_API_KEY: "unrelated" } });
  expect((await sources.dsh()).accountScope).toBeNull();
  expect(request).not.toHaveBeenCalled();

  save(".dsh/.credentials.yaml", { refs: { DEEPSEEK_API_KEY: "native-fixture" } });
  const result = await sources.dsh();
  expect(result).toMatchObject({ provider: "DeepSeek API", balances: [{ amount: "2.00" }] });
  expect(JSON.stringify(result)).not.toContain("native-fixture");
  expect(request).toHaveBeenCalledOnce();
  expect(sources.dsh.displayOnly).toBe(true);

  save(".dsh/profiles/headless/cordis.patch.yml", [{ id: "acp", config: { provider: "custom" } }]);
  expect((await sources.dsh()).error).toBe("provider_quota_unknown");
  expect(request).toHaveBeenCalledOnce();
});

test("DSH does not infer a default from a key alone or through a custom profile or endpoint", async () => {
  const env = { DEEPSEEK_API_KEY: "fixture" };
  const { sources, request } = fixture(env);
  expect((await sources.dsh()).error).toBe("no_active_provider");
  save(".dsh/profiles/headless/package.json", { dsh: { profile: { bundles: ["custom"] } } });
  expect((await sources.dsh()).error).toBe("no_active_provider");
  save(".dsh/profiles/headless/package.json", headless);
  save(".dsh/settings.yaml", { "llm-deepseek": { baseURL: "https://custom.example.test/v1" } });
  expect((await sources.dsh()).error).toBe("provider_quota_unknown");
  expect(request).not.toHaveBeenCalled();
});

test("the DSH launch environment takes precedence over a different stored key", async () => {
  save(".dsh/settings.yaml", { acp: { provider: "deepseek-official" } });
  const { sources, request } = fixture({ DEEPSEEK_API_KEY: "launch" });
  const launch = await sources.dsh.identifyAccount!();
  expect(launch).toBeTruthy();
  save(".dsh/.credentials.yaml", { refs: { DEEPSEEK_API_KEY: "stored" } });
  expect(await sources.dsh.identifyAccount!()).toBe(launch);
  expect(request).not.toHaveBeenCalled();
});

test("OpenCode needs a selected, enabled Zen model before labeling it free", async () => {
  const { sources, request } = fixture();
  const file = ".config/opencode/opencode.json";
  save(".local/state/opencode/model.json", { recent: [{ providerID: "opencode", modelID: "example-free" }] });
  expect((await sources.opencode()).error).toBe("no_active_provider");
  for (const model of ["opencode/big-pickle", "opencode/example-free#fast", { providerID: "opencode", model: "example-free" }]) {
    save(file, { model });
    expect(await sources.opencode()).toMatchObject({ accountScope: null, windows: [], error: "free_tier_no_quota" });
  }
  save(file, { model: "opencode/example-free", disabled_providers: ["opencode"] });
  expect((await sources.opencode()).error).toBe("no_active_provider");
  save(file, { model: "opencode/example-free", provider: { opencode: { options: { baseURL: "https://custom.example.test" } } } });
  expect((await sources.opencode()).error).toBe("provider_quota_unknown");
  save(file, { model: "other/example-free" });
  expect((await sources.opencode()).error).toBe("provider_quota_unknown");
  expect(request).not.toHaveBeenCalled();
});

test("OpenCode never combines a partial project model with the global payer", async () => {
  const { sources, request } = fixture({ DEEPSEEK_API_KEY: "fixture" });
  save(".config/opencode/opencode.json", { model: { providerID: "deepseek", model: "first" } });
  save("opencode.json", { model: { model: "other" } });
  expect((await sources.opencode()).error).toBe("no_active_provider");
  expect(request).not.toHaveBeenCalled();
});

test("Pi requires both a local provider and a loopback endpoint for the selected model", async () => {
  const { sources, request } = fixture();
  const select = (id: string, baseUrl: string, override?: string) => {
    save(".pi/agent/settings.json", { defaultProvider: id, defaultModel: "selected" });
    save(".pi/agent/models.json", { providers: { [id]: {
      baseUrl, models: [{ id: "selected", baseUrl: override }, { id: "other", baseUrl: "http://localhost:8000" }],
    } } });
  };
  for (const base of ["http://localhost:8000/v1", "http://127.0.0.1:8080", "http://[::1]:8080"]) {
    select("custom-local", base);
    expect(await sources.pi()).toMatchObject({ accountScope: null, windows: [], error: "local_model_no_quota" });
  }
  select("custom-local", "http://localhost:8000", "https://custom.example.test");
  expect((await sources.pi()).error).toBe("provider_quota_unknown");
  select("custom-local", "http://localhost.example.test");
  expect((await sources.pi()).error).toBe("provider_quota_unknown");
  select("proxy", "http://127.0.0.1:8000");
  expect((await sources.pi()).error).toBe("provider_quota_unknown");
  expect(request).not.toHaveBeenCalled();
});
