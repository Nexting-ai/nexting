import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import { tryLocalPiStep } from "../../src/scheduler-runners/local-pi.js";
import type { StepRunnerDeps, StepRunOptions } from "../../src/scheduler-runners/types.js";

const main = { engine: "pi", direct: true, readOnly: true, prompt: "only reply", cwd: "/work" } as const;
const provider = "test-local", model = "example", apiKey = "test-value";
const profile = { baseUrl: "http://127.0.0.1:19991/v1", api: "openai-completions", apiKey, models: [{ id: model }] };
const assistant = { role: "assistant", provider, model, stopReason: "stop", content: [{ type: "text", text: "42" }],
  usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 } };
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(patch: Record<string, unknown> = {}, name = provider) {
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), "local-pi-test-"));
  dirs.push(agent);
  fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ defaultProvider: name, defaultModel: model }), { mode: 0o600 });
  fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { [name]: { ...profile, ...patch } } }), { mode: 0o600 });
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
    kill() { queueMicrotask(() => child.emit("close", null)); return true; },
  });
  let spawned: { bin: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string } | undefined;
  const deps: StepRunnerDeps = {
    env: { PI_CODING_AGENT_DIR: agent, OPENAI_API_KEY: "must-not-pass", HTTPS_PROXY: "http://proxy.test:1234" },
    resolveCliImpl: engine => ({ engine, selection: { mode: "auto" }, source: "automatic", path: "/opt/fake/" + engine }),
    spawnImpl: ((bin: string, args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string }) => {
      spawned = { bin, args, env: opts.env, cwd: opts.cwd };
      return child as unknown as ChildProcess;
    }) as StepRunnerDeps["spawnImpl"],
  };
  const run = (opts: Partial<StepRunOptions> = {}) => tryLocalPiStep({ ...main, ...opts }, () => {}, deps);
  const finish = (changes: Record<string, unknown> = {}) => {
    child.stdout.write(JSON.stringify({ type: "message_end", message: { ...assistant, ...changes } }) + "\n");
    child.emit("close", 0);
  };
  return { child, run, finish, spawn: () => spawned, deps, agent };
}

test("unavailable sandbox never authorizes a loopback exemption", () => {
  const f = fixture();
  f.deps.platform = "linux";
  expect(f.run()).toBeUndefined();
  expect(f.spawn()).toBeUndefined();
});

describe.skipIf(process.platform !== "darwin" || !fs.existsSync("/usr/bin/sandbox-exec"))("local Pi turn on macOS", () => {
  test("pins one local model and port, never exports cloud keys, writes no secret, and removes its profile", async () => {
    const f = fixture(), h = f.run()!;
    const { bin, args, env, cwd } = f.spawn()!;
    expect(bin).toBe("/usr/bin/sandbox-exec");
    expect(args[1]).toContain('(deny network*) (allow network-outbound (remote tcp "localhost:19991"))');
    expect(args).toEqual(expect.arrayContaining(["--no-extensions", "--no-tools", "--no-mcp", "--no-context-files", "--no-session"]));
    expect(args).not.toContain(main.prompt);
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
    const isolation = env.PI_CODING_AGENT_DIR!;
    expect(isolation).not.toBe(f.agent);
    expect(cwd).toBe(path.join(isolation, "work"));
    const content = fs.readFileSync(path.join(isolation, "models.json"), "utf8");
    expect(content).not.toContain(apiKey);
    expect(JSON.parse(content).providers[provider].baseUrl).toBe(profile.baseUrl);
    f.finish();
    await expect(h.done).resolves.toMatchObject({ kind: "done", text: "42", usage: assistant.usage });
    expect(fs.existsSync(isolation)).toBe(false);
  });

  test.each([
    [{}, { usage: null }],
    [{ input: 0, output: 0 }, { usage: null }],
    [{ output: 4 }, { usage: { output: 4 }, usageIncomplete: true }],
  ] as const)("never treats incomplete usage as confirmed zero (%j)", async (usage, expected) => {
    const f = fixture(), handle = f.run()!;
    f.finish({ usage });
    await expect(handle.done).resolves.toMatchObject({ kind: "done", ...expected });
  });

  test("only accepts direct readonly requests with the selected native model", async () => {
    const f = fixture();
    expect(f.run({ direct: false })).toBeUndefined();
    expect(f.run({ readOnly: false })).toBeUndefined();
    await expect(f.run({ model: "different" })!.done).resolves.toMatchObject({ kind: "error", text: "pi_model_unconfirmed" });
    expect(f.spawn()).toBeUndefined();
  });

  test.each([
    { baseUrl: "http://127.0.0.1:19991/v1?redirect=other" },
    { baseUrl: "http://127.0.0.1:19991@other.test/v1" },
    { baseUrl: "http://host.test:19991/v1" },
    { headers: { Authorization: "unsafe" } },
    { modelOverrides: { [model]: { baseUrl: "http://host.test" } } },
    { models: [{ id: model, baseUrl: "http://host.test" }] },
    { models: [{ id: model }, { id: model }] },
    { apiKey: "!get-key" },
  ])("rejects ambiguous or executable settings %o", patch => {
    const f = fixture(patch);
    expect(f.run()).toBeUndefined();
    expect(f.spawn()).toBeUndefined();
  });

  test("a generic loopback proxy for a remote provider is ineligible", () => {
    expect(fixture({}, "remote").run()).toBeUndefined();
  });

  test.each([
    [{ model: "different" }, "pi_model_unconfirmed"],
    [{ errorMessage: "ECONNREFUSED private detail" }, "pi_local_service_unavailable"],
    [{ stopReason: "error" }, "pi_local_request_failed"],
    [{ content: [] }, "pi_empty_response"],
  ] as const)("rejects unsuccessful assistant events even on exit zero", async (changes, text) => {
    const f = fixture(), h = f.run()!;
    f.finish(changes);
    await expect(h.done).resolves.toMatchObject({ kind: "error", text });
  });

  test("cancellation discards partial success and cleans the temporary profile", async () => {
    const f = fixture(), h = f.run()!, dir = f.spawn()!.env.PI_CODING_AGENT_DIR!;
    h.stop();
    await expect(h.done).resolves.toMatchObject({ kind: "error", text: "cancelled" });
    expect(fs.existsSync(dir)).toBe(false);
  });
});
