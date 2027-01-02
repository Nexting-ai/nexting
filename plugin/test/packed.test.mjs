import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, readdirSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { WebSocket } from "ws";

function unpack(t) {
  const home = mkdtempSync(join(tmpdir(), "pinclaw-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  execFileSync("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", home]);
  const archive = join(home, readdirSync(home).find((name) => name.endsWith(".tgz")));
  const entries = execFileSync("tar", ["-tf", archive], { encoding: "utf8" });
  assert.doesNotMatch(entries, /\/(?:node_modules|acp)\//);
  execFileSync("tar", ["-xf", archive, "-C", home]);
  const root = join(home, "package");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.deepEqual(manifest.openclaw.extensions, manifest.openclaw.runtimeExtensions);
  for (const name of Object.keys(manifest.dependencies)) {
    cpSync(join("node_modules", name), join(home, "node_modules", name), { recursive: true });
  }
  return { home, root, manifest };
}

test("published plugin authenticates, disconnects, reconnects and pushes", { timeout: 15000 }, async (t) => {
  const { root, home, manifest } = unpack(t);
  const previousHome = process.env.HOME;
  t.after(() => { process.env.HOME = previousHome; });
  t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 503 }));
  process.env.HOME = home;
  const { default: plugin } = await import(pathToFileURL(join(root, manifest.openclaw.extensions[0])));
  const warnings = [];
  const channels = [];
  const api = {
    logger: { warn: (text) => warnings.push(text) },
    registerChannel: ({plugin}) => channels.push(plugin.id),
    registerCli() {}, registerCommand() {}, registerHook() {},
  };
  plugin.register({ ...api, runtime: { version: "2026.5.3" } });
  assert.match(warnings[0], /OpenClaw/);
  plugin.register({ ...api, runtime: { version: "2026.12.10" } });
  assert.equal(warnings.length, 1);
  assert.deepEqual(channels, ["pinclaw", "pinclaw"]);

  const { PinclawWsServer } = await import(pathToFileURL(join(root, "dist/src/ws-server.js")));
  const token = crypto.randomUUID();
  const server = new PinclawWsServer({
    port: 0, authToken: token, gatewayUrl: "http://127.0.0.1:1", gatewayToken: "",
    log: { info() {}, warn() {}, error() {} },
  });
  await server.start();
  assert.equal(server.getPluginVersion(), manifest.version);
  t.after(() => server.stop());
  const url = "ws://127.0.0.1:" + server.httpServer.address().port;
  for (const credential of ["invalid", token, token]) {
    const socket = new WebSocket(url);
    t.after(() => socket.terminate());
    await once(socket, "open");
    const closed = once(socket, "close");
    const auth = once(socket, "message");
    socket.send(JSON.stringify({ type: "auth", deviceId: "device", token: credential }));
    const reply = JSON.parse((await auth)[0]);
    if (credential !== token) {
      assert.equal(reply.type, "error");
      assert.equal((await closed)[0], 4003);
      continue;
    }
    assert.equal(reply.type, "auth_ok");
    const pong = once(socket, "pong");
    socket.ping("ready");
    assert.equal((await pong)[0].toString(), "ready");
    const pushed = once(socket, "message");
    assert.ok((await server.sendToDevice("device", "hello")).ok);
    assert.equal(JSON.parse((await pushed)[0]).content, "hello");
    socket.close();
    await closed;
  }
});

test("OpenClaw loads the packaged channel and CLI", { skip: process.env.TEST_OPENCLAW !== "1" }, (t) => {
  const { home, root } = unpack(t);
  mkdirSync(join(home, ".openclaw"));
  writeFileSync(join(home, ".openclaw/openclaw.json"), JSON.stringify({
    plugins: { allow: ["pinclaw"], load: { paths: [root] }, entries: { pinclaw: { enabled: true } } },
    channels: { pinclaw: { enabled: true } },
  }));
  const output = execFileSync(process.execPath, [
    "node_modules/openclaw/openclaw.mjs", "plugins", "inspect", "pinclaw", "--runtime", "--json",
  ], { env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8", timeout: 90000 });
  const { plugin } = JSON.parse(output);
  assert.equal(plugin.status, "loaded", plugin.error);
  assert.ok(plugin.channelIds.includes("pinclaw"));
  assert.ok(plugin.cliCommands.includes("pinclaw"));
});
