import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("state upgrades protect existing files and diagnostics omit device data", async t => {
  const home = mkdtempSync(join(tmpdir(), "plugin-privacy-"));
  const env = { ...process.env };
  process.env.HOME = process.env.USERPROFILE = home;
  t.after(() => {
    for (const name of ["HOME", "USERPROFILE"]) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
    rmSync(home, { recursive: true, force: true });
  });
  const state = join(home, ".openclaw", "pinclaw-device-state.json");
  mkdirSync(join(home, ".openclaw"));
  mkdirSync(join(home, "clawd"));
  writeFileSync(state, "{}", { mode: 0o644 });
  const messages: string[] = [];
  const log = (...args: unknown[]) => messages.push(args.join(" "));
  const { DeviceManager } = await import("../src/core/device-manager.js");
  const manager = new DeviceManager({ info: log, warn: log, error: log });
  const device = "fixture-phone";
  manager.registerSkills(device, [{ id: "fixture-skill", name: "fixture-title", enabled: true,
    permission: "authorized", tools: [{ name: "fixture-tool", description: "test tool", parameters: [] }] }]);
  manager.updateContextHints(device, [{ skill: "fixture-hint", summary: "fixture-secret", updatedAt: "now" }]);
  assert.equal(JSON.parse(readFileSync(state, "utf8")).deviceId, device);
  if (process.platform !== "win32") assert.equal(statSync(state).mode & 0o777, 0o600);
  assert.ok(messages.length > 0);
  for (const marker of [home, "fixture-"]) assert.ok(!messages.join("").includes(marker));
});

test("the channel marks both default and named account credentials as sensitive", () => {
  const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  const hints = manifest.channelConfigs.pinclaw.uiHints;
  for (const scope of ["", "accounts.*."]) {
    for (const key of ["authToken", "relay.token"]) assert.equal(hints[scope + key]?.sensitive, true);
  }
});

test("host diagnostics preserve counters and error categories without private paths", async () => {
  const { channelLogger, failureKind } = await import("../src/core/host-output.js");
  const lines: string[] = [];
  const record = (...values: unknown[]) => {
    assert.equal(values.length, 1);
    lines.push(String(values[0]));
  };
  const log = channelLogger({ info: record, warn: record, error: record }, "[channel]")!;
  log.info("Connected %d peer(s)", 2);
  log.warn("Connection:", failureKind(Object.assign(new Error("sample-private-path"), { code: "ECONNRESET" })));
  log.error("Login:", failureKind({ message: "sample-private-data", code: "sample-private-error" }));
  assert.deepEqual(lines, ["[channel] Connected 2 peer(s)", "[channel] Connection: ECONNRESET", "[channel] Login: failed"]);
  assert.equal(channelLogger(undefined, "[channel]"), undefined);
});
