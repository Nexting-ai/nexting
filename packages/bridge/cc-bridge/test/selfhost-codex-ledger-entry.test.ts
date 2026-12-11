import { afterEach, expect, test, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BridgeOptions } from "../src/bridge.js";
import { selfHostedMain } from "../src/selfhost-cli.js";
import { managedThreadLedgerPath } from "../src/codex-managed-thread-ledger.js";
import { parseSelfHostedConnection, prepareSelfHostedState } from "../src/selfhost/config.js";

// Exercise the real CLI/config/profile wiring without starting a bridge,
// engine, ownership process or native account lookup.
const runtime = vi.hoisted(() => ({ start: vi.fn(), ownership: vi.fn() }));
vi.mock("../src/bridge.js", () => ({ startBridge: runtime.start }));
vi.mock("../src/selfhost/runtime-ownership.js", () => ({ acquireSelfHostedRuntimeOwnership: runtime.ownership }));
vi.mock("../src/selfhost/e2e-storage.js", () => ({ createSelfHostedE2EStores: () => ({ identity: {}, persistence: {} }) }));

let directory = "";
const env = { ...process.env };
const initialSignals = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
afterEach(() => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) for (const listener of process.listeners(signal)) {
    if (!initialSignals[signal].includes(listener)) process.removeListener(signal, listener);
  }
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env); vi.restoreAllMocks();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

test.each(["codex", "cc", "cursor"] as const)("standalone %s selects only its own managed ledger profile", async engine => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-ledger-entry-"));
  runtime.start.mockReset().mockReturnValue({ stop() {} });
  runtime.ownership.mockReset().mockResolvedValue({ markRuntimeStarting() {}, startupFailed: async () => {}, stop: async () => {} });
  vi.spyOn(console, "log").mockImplementation(() => {});
  const bundle = { version: 1, serverUrl: "http://127.0.0.1:12345", accountScope: "selfhost:ledger-fixture", bridges: {
    [engine]: { engine, token: "synthetic-token", bridgeId: `synthetic-${engine}`, accountDeviceId: "synthetic-computer" },
  } };
  const file = path.join(directory, "connection.json"); fs.writeFileSync(file, JSON.stringify(bundle), { mode: 0o600 });
  const root = path.join(directory, "state");
  const state = prepareSelfHostedState(root, parseSelfHostedConnection(bundle, engine));
  await selfHostedMain(["--config", file, "--engine", engine, "--state-dir", root]);
  const options = runtime.start.mock.calls[0][0] as BridgeOptions;
  expect(options.engine).toBe(engine === "cc" ? "claude" : engine);
  expect(options.codexManagedLedger === true).toBe(engine === "codex");
  // Standalone exposes Web-owned terminals, not the official wrapped-shell
  // CLI. The in-process terminal hub needs no filesystem socket listener.
  expect(options.hub).toBeUndefined();
  expect(managedThreadLedgerPath()).toBe(path.join(state, "codex-managed-threads.json"));
  expect(process.env.NEXTING_CODEX_HOME).toBe(path.join(state, "codex-home"));
  expect(options.e2eEnabled).toBe(true);
  expect(options.accountDeviceId).toBe("synthetic-computer");
});
