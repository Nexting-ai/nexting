import { test } from "node:test";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

test("the built connector can authenticate and read health from the installed gateway", {
  skip: process.env.TEST_OPENCLAW_GATEWAY !== "1", timeout: 90_000,
}, async t => {
  const home = mkdtempSync(join(tmpdir(), "local-gateway-"));
  const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = home;
  let child, ended, rpc;
  t.after(async () => {
    rpc?.close();
    if (child && ended) {
      if (child.exitCode === null) child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 6000);
      try { await ended; } finally { clearTimeout(timer); }
    }
    for (const [key, value] of Object.entries(original)) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  const { GatewayRpc } = await import("../dist/src/core/gateway-rpc.js");
  const state = join(home, ".openclaw");
  const config = join(state, "openclaw.json");
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(config, JSON.stringify({
    gateway: { mode: "local", bind: "loopback", controlUi: { enabled: false } },
    discovery: { mdns: { mode: "off" } }, update: { checkOnStart: false },
    browser: { enabled: false }, plugins: { enabled: false },
  }), { mode: 0o600 });
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const token = randomUUID();
  const cli = fileURLToPath(new URL("../node_modules/openclaw/openclaw.mjs", import.meta.url));
  child = spawn(process.execPath, [
    cli, "gateway", "run", "--port", String(port), "--bind", "loopback",
    "--auth", "token", "--allow-unconfigured", "--tailscale", "off",
  ], {
    cwd: home, stdio: "ignore",
    env: {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: tmpdir(),
      OPENCLAW_HOME: home, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: config,
      OPENCLAW_GATEWAY_TOKEN: token, OPENCLAW_NO_RESPAWN: "1",
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1", OPENCLAW_DISABLE_BONJOUR: "1",
      OPENCLAW_SKIP_CHANNELS: "1", OPENCLAW_SKIP_CRON: "1", OPENCLAW_SKIP_GMAIL_WATCHER: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    },
  });
  ended = once(child, "exit");
  const gatewayUrl = "http://127.0.0.1:" + port;
  const deadline = Date.now() + 45000;
  while (true) {
    assert.ok(child.exitCode === null && Date.now() < deadline, "local gateway did not start");
    try {
      const response = await fetch(gatewayUrl + "/healthz", { signal: AbortSignal.timeout(800) });
      await response.body?.cancel();
      if (response.ok) break;
    } catch { /* the private loopback listener may still be starting */ }
    await delay(150);
  }
  rpc = new GatewayRpc({ gatewayUrl, gatewayToken: token, log: { info() {}, warn() {}, error() {} } });
  rpc.connect();
  for (let i = 0; i < 100 && !rpc.isReady; i++) await delay(100);
  assert.ok(rpc.isReady, "gateway handshake failed");
  assert.equal((await rpc.rpc("health", {})).ok, true);
});
