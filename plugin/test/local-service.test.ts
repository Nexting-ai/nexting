import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("local use needs no service, activation or version request", async t => {
  const home = mkdtempSync(join(tmpdir(), "local-plugin-"));
  const before = { ...process.env };
  process.env.HOME = home;
  delete process.env.PINCLAW_RELAY_URL;
  t.after(() => {
    process.env.HOME = before.HOME;
    if (before.PINCLAW_RELAY_URL === undefined) delete process.env.PINCLAW_RELAY_URL;
    else process.env.PINCLAW_RELAY_URL = before.PINCLAW_RELAY_URL;
    rmSync(home, { recursive: true, force: true });
  });
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (target: string | URL) => {
    calls.push(String(target));
    return Response.json({ code: "A&B", relayToken: "sample", subdomain: "test", expiresIn: 300 });
  });
  const { VersionChecker } = await import("../src/core/version-check.js");
  const { handlePinclawLogin, handlePinclawLogout, handlePinclawStatus, writeRelayConfig } = await import("../src/cli-auth.js");
  const checker = new VersionChecker({ info() {}, warn() {}, error() {} });
  assert.equal(await checker.checkForUpdates(), false);
  assert.deepEqual(calls, []);
  assert.equal(checker.getPluginVersion(), JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  assert.match((await handlePinclawLogin({})).text, /PINCLAW_RELAY_URL/);
  assert.deepEqual(calls, []);
  process.env.PINCLAW_RELAY_URL = "wss://relay.example.org/tenant/";
  const result = await handlePinclawLogin({});
  assert.deepEqual(calls, ["https://relay.example.org/tenant/api/v1/relay/bootstrap"]);
  assert.match(result.text, /https:\/\/relay\.example\.org\/tenant\/account\/pair\?code=A%26B/);
  const config = join(home, ".openclaw", "openclaw.json");
  const stored = JSON.parse(readFileSync(config, "utf8")).channels.pinclaw;
  assert.equal(stored.relay.url, "wss://relay.example.org/tenant");
  assert.equal(stored.relay.token, "sample");
  assert.ok(stored.authToken?.trim());
  assert.ok(!result.text.includes(stored.authToken));
  if (process.platform !== "win32") assert.equal(statSync(config).mode & 0o077, 0);
  assert.ok(!(await handlePinclawStatus({})).text.includes("sample"));
  await handlePinclawLogout({});
  const local = JSON.parse(readFileSync(config, "utf8")).channels.pinclaw;
  assert.equal(local.authToken, stored.authToken);
  assert.equal(local.relay, undefined);
  writeFileSync(config, "{broken");
  assert.match((await handlePinclawLogin({})).text, /Cannot read/);
  assert.equal(calls.length, 1);
  assert.throws(() => writeRelayConfig({ relayToken: "example", pinclawToken: "local", subdomain: "test",
    relayUrl: "wss://relay.example.org/tenant" }));
  assert.equal(readFileSync(config, "utf8"), "{broken");
});

test("outbound text and media report unavailable recipients without recording content", async t => {
  const { pinclawPlugin } = await import("../src/channel.js");
  const { setPinclawWsServer } = await import("../src/runtime.js");
  const logs: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => logs.push(String(args)));
  t.after(() => { setPinclawWsServer(null); setPinclawWsServer(null, "named"); });
  const target = { to: "test-peer", text: "private-marker", mediaUrl: "https://example.org/mock" };
  const send = pinclawPlugin.outbound;
  await assert.rejects(send.sendText(target), /unavailable/i);
  setPinclawWsServer({ sendToDevice: async () => ({ ok: false }) } as any);
  await assert.rejects(send.sendText(target), /unavailable/i);
  await assert.rejects(send.sendMedia(target), /unavailable/i);
  const received: string[][] = [];
  setPinclawWsServer({
    sendToDevice: async (...args: string[]) => { received.push(args); return { ok: true }; },
  } as any, "named");
  await assert.rejects(send.sendText({ ...target, accountId: "other" }), /unavailable/i);
  await assert.rejects(send.sendText(target), /unavailable/i);
  await send.sendText({ ...target, accountId: "named", text: "[DELIVERY:NOTIFY] private-marker" });
  await send.sendMedia({ ...target, accountId: "named" });
  assert.deepEqual(received, [
    ["test-peer", "private-marker"], ["test-peer", "private-marker\n[media: https://example.org/mock]"],
  ]);
  await send.sendText({ ...target, text: "[DELIVERY:SILENT] private-marker" });
  await send.sendMedia({ ...target, text: "[DELIVERY:RESULT] [NO_REPLY]" });
  assert.ok(!logs.join("").includes("private-marker"));
});
