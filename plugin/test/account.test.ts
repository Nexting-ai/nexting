import test from "node:test";
import assert from "node:assert/strict";
import { accountRelay, channelAccounts, runAccount } from "../src/account.js";

const configured = { authToken: "local-default" };
const cfg = { channels: { pinclaw: {
  accounts: { default: configured, named: { authToken: "local-other" } },
} } };
const account = channelAccounts.resolveAccount(cfg);
const env = { token: "process-credential", url: "wss://relay.example.org" };

test("local accounts require credentials and only the default can use a process relay", () => {
  assert.deepEqual(channelAccounts.listAccountIds(cfg), ["default", "named"]);
  assert.deepEqual(channelAccounts.listAccountIds({ channels: { pinclaw: { enabled: false } } }), []);
  assert.equal(account.authToken, configured.authToken);
  assert.equal(channelAccounts.isEnabled(account), true);
  assert.equal(channelAccounts.isEnabled(channelAccounts.resolveAccount({ channels: { pinclaw: {} } })), false);
  assert.equal(channelAccounts.resolveAccount(cfg, "toString").enabled, false);
  assert.deepEqual(accountRelay(account, env), env);
  const named = channelAccounts.resolveAccount(cfg, "named");
  assert.equal(named.authToken, "local-other");
  assert.equal(accountRelay(named, env), undefined);
  const withRelay = { ...named, config: { relay: { enabled: true, token: "local" } } };
  assert.throws(() => accountRelay(withRelay, env), /relay URL/);
  assert.deepEqual(accountRelay(withRelay, env, "https://example.org"), { token: "local", url: "wss://example.org" });
  assert.equal(accountRelay({ ...account, config: { relay: { enabled: false, token: "" } } }, env), undefined);
});

test("shutdown during startup or relay failure leaves no stale registration", async () => {
  for (const mode of ["before", "starting", "connecting", "failing", "running", "replaced"]) {
    const controller = new AbortController();
    const status: boolean[] = [];
    const log: string[] = [];
    const server = {
      async start() { log.push("start"); if (mode === "starting") controller.abort(); },
      stop() { log.push("stop"); },
    };
    const replacement = { ...server };
    let registered: typeof server | null = null;
    const relay = {
      async start() {
        log.push("connect");
        if (mode === "connecting") controller.abort();
        if (mode === "failing") throw new Error("relay unavailable");
      },
      stop() { log.push("disconnect"); },
    };
    if (mode === "before") controller.abort();
    const task = runAccount({
      abortSignal: controller.signal, account,
      setStatus({ running }) {
        status.push(running);
        if (mode === "replaced") registered = replacement;
        if (running) queueMicrotask(() => controller.abort());
      },
    }, server, relay, () => registered, value => { registered = value; });
    if (mode === "failing") await assert.rejects(task, /relay unavailable/);
    else await task;
    assert.deepEqual(log, mode === "before" ? [] : mode === "starting"
      ? ["start", "disconnect", "stop"] : ["start", "connect", "disconnect", "stop"]);
    assert.deepEqual(status, mode === "replaced" ? [true] : mode === "running" ? [true, false] : []);
    assert.equal(registered, mode === "replaced" ? replacement : null);
  }
});

test("only a matching default relay can receive generated media and it cannot redirect credentials", async t => {
  const { mediaUploadFor } = await import("../src/core/media-upload.js");
  assert.equal(mediaUploadFor("named", env, env), undefined);
  assert.equal(mediaUploadFor("default", undefined, env), undefined);
  assert.equal(mediaUploadFor("default", env, { token: "other", url: env.url }), undefined);
  assert.equal(mediaUploadFor("default", env, { token: env.token }), undefined);
  assert.equal(mediaUploadFor("default", env, { token: env.token, url: "https://other.example.org" }), undefined);
  const calls: { url: string; options: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    calls.push({ url, options });
    if (calls.length === 2) return new Response("unavailable", { status: 503 });
    if (calls.length === 3) throw new Error("timeout");
    return Response.json({ url: "https://relay.example.org/media/example" });
  });
  const upload = mediaUploadFor("default", env, env);
  assert.ok(upload);
  const send = () => upload("/private/example.png", Buffer.from("sample"), "image/png");
  assert.equal(await send(), "https://relay.example.org/media/example");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://relay.example.org/api/v1/relay/media-upload");
  assert.equal(calls[0].options.redirect, "error");
  assert.deepEqual(JSON.parse(String(calls[0].options.body)), {
    relayToken: env.token, filename: "example.png", mimeType: "image/png", data: "c2FtcGxl",
  });
  assert.equal(await send(), null);
  assert.equal(await send(), null);
});
