import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import { runDirectOpenClaw } from "../../src/scheduler-runners/direct-openclaw.js";
import type { StepRunnerDeps } from "../../src/scheduler-runners/types.js";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const primary = "example/small", key = "fixture-only-key";
const model = { primary, fallbacks: [] };
const provider = { baseUrl: "https://provider.test/v1", apiKey: key, api: "openai-completions", models: [{ id: "small" }] };
const config = {
  agents: { defaults: { model } },
  models: { mode: "replace", providers: { example: provider } },
};
const json = (file: string, data: object) => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
};

function fixture(profile: object = config, extras: NodeJS.ProcessEnv = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexting-openclaw-test-"));
  roots.push(home);
  const root = path.join(home, ".openclaw"), file = path.join(root, "openclaw.json"), cwd = path.join(home, "project");
  fs.mkdirSync(cwd);
  json(file, profile);
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
    kill() { queueMicrotask(() => child.emit("close", null)); return true; },
  });
  let spawned: { bin: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string } | undefined;
  const deps: StepRunnerDeps = {
    env: { HOME: home, OPENAI_API_KEY: "unrelated", ANTHROPIC_API_KEY: "unrelated", XDG_RUNTIME_DIR: "outside", ...extras },
    allowedScratchRoot: home,
    resolveCliImpl: engine => ({ engine, selection: { mode: "auto" }, source: "automatic", path: "/opt/fake/" + engine }),
    spawnImpl: ((bin: string, args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string }) => {
      spawned = { bin, args, env: opts.env, cwd: opts.cwd };
      return child as unknown as ChildProcess;
    }) as StepRunnerDeps["spawnImpl"],
  };
  const run = () => runDirectOpenClaw({ engine: "openclaw", prompt: "secret question", direct: true,
    readOnly: true, cwd, scratchDir: cwd }, deps);
  const finish = (patch: object = {}, text = "42") => {
    child.stdout.write(JSON.stringify({
      meta: { agentMeta: { provider: "example", model: "small", ...patch } },
      payloads: [{ text }],
    }));
    child.emit("close", 0);
  };
  return { run, finish, file, home, root, child, spawn: () => spawned };
}

test.each([
  { apiKey: "${KEY}" }, { apiKey: "!key" }, { headers: { Authorization: "other" } },
  { baseUrl: "https://user@provider.test/v1" }, { baseUrl: "http://provider.test/v1" },
  { baseUrl: "https://provider.test/v1?key=example" }, { baseUrl: "https://provider.test/v1#frag" },
  { models: [{ id: "different" }] }, { models: [{ id: "small" }, { id: "small" }] },
  { models: [{ id: "small", baseUrl: "https://elsewhere.test" }] },
])("refuses an unverified OpenClaw provider %o before launch", async patch => {
  const f = fixture({ ...config, models: { providers: { example: { ...provider, ...patch } } } });
  await expect(f.run().done).resolves.toMatchObject({ kind: "down", text: "openclaw_provider_unconfirmed" });
  expect(f.spawn()).toBeUndefined();
});

describe.skipIf(process.platform === "win32")("OpenClaw local files", () => {
  test.each([
    { agents: { defaults: { model: { primary, fallbacks: ["other/model"] } } } },
    { agents: { defaults: { model }, list: [{ id: "../outside" }] } },
    { agents: { defaults: { model }, list: [{ id: "one" }, { id: "two" }] } },
    { auth: { profiles: { extra: { provider: "example" } } } },
    { auth: { order: { example: ["extra"] } } },
  ])("refuses multiple payment routes %o", async patch => {
    const f = fixture({ ...config, ...patch });
    await expect(f.run().done).resolves.toMatchObject({ kind: "down", text: "account_ambiguous" });
    expect(f.spawn()).toBeUndefined();
  });

  test("checks the active agent's own authentication file", async () => {
    const f = fixture({ ...config, agents: { defaults: { model }, list: [{ id: "ops" }] } });
    json(path.join(f.root, "agents/ops/agent/auth-profiles.json"), { profiles: { extra: { provider: "example" } } });
    await expect(f.run().done).resolves.toMatchObject({ kind: "down", text: "account_ambiguous" });
    expect(f.spawn()).toBeUndefined();
  });
  test("does not follow config symlinks", async () => {
    const f = fixture();
    fs.renameSync(f.file, f.file + ".other");
    fs.symlinkSync(f.file + ".other", f.file);
    await expect(f.run().done).resolves.toMatchObject({ kind: "down", text: "openclaw_provider_unconfirmed" });
    expect(f.spawn()).toBeUndefined();
  });
});

describe.skipIf(process.platform !== "darwin" || !fs.existsSync("/usr/bin/sandbox-exec"))("embedded OpenClaw on macOS", () => {
  test("uses a fresh home, an isolated working directory and exactly one key", async () => {
    const f = fixture(), handle = f.run(), { env, cwd, bin, args } = f.spawn()!;
    expect(bin).toBe("/usr/bin/sandbox-exec");
    expect(args).toEqual(expect.arrayContaining(["--local", "--model", primary, "--message-file"]));
    expect(args).not.toContain("secret question");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.XDG_RUNTIME_DIR).toBeUndefined();
    expect(env.HOME).not.toBe(f.home);
    expect(cwd).toBe(path.join(env.HOME!, "workspace"));
    expect(env.NEXTING_EMBEDDED_KEY).toBe(key);
    const body = fs.readFileSync(env.OPENCLAW_CONFIG_PATH!, "utf8");
    expect(body).not.toContain(key);
    expect(JSON.parse(body)).toMatchObject({ agents: { defaults: { model } }, tools: { deny: ["*"] } });
    f.finish({ usage: { input: 12, output: 2 }, lastCallUsage: { input: 5, output: 1 } }, "answer " + key);
    await expect(handle.done).resolves.toEqual({ kind: "done", text: "answer [redacted]", costUsd: null,
      usage: { input: 12, output: 2, cacheRead: 0, cacheWrite: 0 } });
    expect(fs.existsSync(env.HOME!)).toBe(false);
  });

  test.each([{ model: "different" }, { provider: "other" }, { fallbackAttempts: [{}] }])("refuses wrong attribution %o", async meta => {
    const f = fixture(), handle = f.run();
    f.finish(meta);
    await expect(handle.done).resolves.toMatchObject({ kind: "error", text: "openclaw_result_unverified" });
  });

  test("a last-call sample is an incomplete lower bound", async () => {
    const f = fixture(), handle = f.run();
    f.finish({ usage: {}, lastCallUsage: { input: 12, output: 2 } });
    await expect(handle.done).resolves.toMatchObject({ kind: "done", usage: { input: 12, output: 2 }, usageIncomplete: true });
  });

  test("never counts context capacity or a total-only report as measured input", async () => {
    const f = fixture(), handle = f.run();
    f.finish({ promptTokens: 70, contextTokens: 99999, usage: { total: 44 } });
    await expect(handle.done).resolves.toMatchObject({ kind: "done", usage: null, usageIncomplete: true });
  });

  test("rejects an empty answer, retaining the receipt", async () => {
    const f = fixture(), handle = f.run();
    f.finish({ usage: { input: 10, output: 2 } }, " ");
    await expect(handle.done).resolves.toMatchObject({ kind: "error", text: "empty_response", usage: { input: 10, output: 2 } });
  });

  test("only returns the safe provider failure code", async () => {
    const f = fixture(), handle = f.run();
    f.child.stderr.write("EndpointNotOpen " + key);
    f.child.emit("close", 1);
    await expect(handle.done).resolves.toEqual({ kind: "error", text: "provider_endpoint_unavailable" });
  });
});
