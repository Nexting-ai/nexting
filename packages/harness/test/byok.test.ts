import { afterEach, describe, expect, it } from "vitest";
import type { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { byokScope, ByokStore, macByokVault, type ByokVault } from "../src/byok.js";
import { runByokCommand } from "../src/byok-cli.js";
import { runHarnessCli } from "../src/cli.js";

const first = "fixture-key-personal";
const second = "fixture-key-team";
const roots: string[] = [];
function fixture(vault?: ByokVault) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nac-byok-"));
  roots.push(root);
  const entries = new Map<string, string>();
  const secrets = vault ?? {
    available: true,
    read: id => entries.get(id) ?? null,
    write: (id, value) => { entries.set(id, value); },
    remove: id => { entries.delete(id); },
  };
  return { root, entries, store: new ByokStore({ directory: root, vault: secrets }) };
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe("local managed credentials", () => {
  it("supports separate accounts, sharing a key by explicit binding, rotation, and removal without fallback", () => {
    const { root, entries, store } = fixture();
    store.set("deepseek/personal", first);
    store.set("deepseek/team", second);
    store.bind("dsh", "deepseek/personal", "deepseek-chat");
    store.bind("pi", "deepseek/personal", "deepseek-chat");
    const old = store.selection("dsh")!;
    expect(store.key(old.account!) === first).toBe(true);
    expect(byokScope(store.selection("pi")!)).toBe(byokScope(old));
    store.bind("pi", "deepseek/team", "deepseek-chat");
    expect(store.key(store.selection("pi")!.account!) === second).toBe(true);

    store.set("deepseek/personal", second);
    expect(entries.size).toBe(2);
    expect(() => store.key(old.account!)).toThrow("byok_account_changed");
    expect(byokScope(store.selection("dsh")!)).not.toBe(byokScope(old));
    const config = fs.readFileSync(path.join(root, "accounts.json"), "utf8");
    expect([first, second].some(key => config.includes(key) || config.includes(Buffer.from(key).toString("base64")))).toBe(false);
    expect(fs.statSync(path.join(root, "accounts.json")).mode & 0o777).toBe(0o600);

    store.remove("deepseek/personal");
    expect(store.selection("dsh")).toMatchObject({ ref: "deepseek/personal", account: null });
    expect(entries.size).toBe(1);
    store.unbind("dsh");
    expect(store.selection("dsh")).toBeNull();
  });

  it("rejects mismatched endpoints and models, and lists metadata without reading a password", async () => {
    const neverRead = () => { throw new Error("unexpected_keychain_read"); };
    const { store } = fixture({ available: true, read: neverRead, write: () => {}, remove: () => {} });
    await expect(runByokCommand(["set", "openai/agent"], store, () => {}, () => {}, async () => first)).resolves.toBe(0);
    expect(() => store.set("openai/other", second, "https://wrong.invalid/v1")).toThrow("byok_invalid_endpoint");
    expect(() => store.bind("grok", "openai/agent")).toThrow("byok_provider_unsupported");
    expect(() => store.bind("opencode", "openai/agent")).toThrow("byok_model_required");
    const lines: string[] = [];
    await expect(runByokCommand(["list"], store, line => lines.push(line), () => {})).resolves.toBe(0);
    expect(lines.join()).toContain("agent");
    expect(lines.join().includes(first)).toBe(false);
  });

  it("uses stdin for Keychain writes and only addresses its own item in the selected keychain", () => {
    const calls: { argv: string[]; input: string | undefined }[] = [];
    const fakeSecurity = (_file: string, argv: string[], { input }: { input?: string }) => {
      calls.push({ argv, input });
      return { status: 0, stdout: argv[0] === "find-generic-password" ? "fixture-envelope\n" : "", stderr: "" };
    };
    const vault = macByokVault({
      platform: "darwin", keychain: "/test/Fixture Keychain",
      spawnImpl: fakeSecurity as unknown as typeof spawnSync,
    });
    vault.write("test-id", "fixture-envelope");
    vault.remove("test-id");
    expect(calls[0].input).toContain("ai.nexting.agent-control.scheduler.byok.v1");
    expect(calls[0].input).toContain("fixture-envelope");
    expect(calls.flatMap(call => call.argv).includes("fixture-envelope")).toBe(false);
    expect(calls[1].argv.at(-1)).toBe("/test/Fixture Keychain");
    expect(calls[2].argv).toEqual([
      "delete-generic-password", "-s", "ai.nexting.agent-control.scheduler.byok.v1", "-a", "test-id", "/test/Fixture Keychain",
    ]);
    expect(() => macByokVault({ platform: "linux", spawnImpl: fakeSecurity as unknown as typeof spawnSync }).read("test-id"))
      .toThrow("byok_keychain_unsupported");
    expect(calls).toHaveLength(3);
  });

  it("runs the standalone Harness on the bound endpoint and redacts credentials from its result and ledger", async () => {
    const { root, store } = fixture();
    let authorized = false;
    const http = createServer((req, res) => {
      authorized = req.headers.authorization === "Bearer " + first && req.url === "/v1/chat/completions";
      req.resume();
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          choices: [{ message: { content: "done " + first }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        }));
      });
    });
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    try {
      const addr = http.address();
      if (!addr || typeof addr === "string") throw new Error("mock_endpoint_unavailable");
      const endpoint = "http://127.0.0.1:" + addr.port + "/v1";
      store.set("compatible/local", first, endpoint);
      const lines: string[] = [];
      const ledger = path.join(root, "ledger.jsonl");
      const argv = ["run", "--workspace", root, "--prompt", "test", "--model", "mock", "--credential", "compatible/local", "--ledger", ledger];
      const record = (line: string) => lines.push(line);
      await expect(runHarnessCli(argv, {}, record, record, store)).resolves.toBe(0);
      expect(authorized).toBe(true);
      expect(lines.join()).toContain("[redacted]");
      expect((lines.join() + fs.readFileSync(ledger, "utf8")).includes(first)).toBe(false);
      await expect(runHarnessCli([...argv, "--base-url", "https://wrong.invalid"], {}, record, record, store)).resolves.toBe(1);
      expect(lines.at(-1)).toContain("byok_endpoint_mismatch");
    } finally {
      await new Promise<void>(resolve => http.close(() => resolve()));
    }
  });
});
