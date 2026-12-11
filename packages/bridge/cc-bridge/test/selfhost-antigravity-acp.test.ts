import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BRIDGE_TOKEN_ENV_KEYS, withoutBridgeTokens } from "../src/bridge-secrets.js";
import { createAcpSessions } from "../src/selfhost/acp-sessions.js";
import { checkSignIn, type ReadinessContext } from "../src/selfhost/agent-readiness.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("antigravity ACP bridge hardening", () => {
  it("strips Antigravity, Hermes, and OpenClaw bridge tokens from child environments", () => {
    expect(BRIDGE_TOKEN_ENV_KEYS).toContain("NEXTING_ANTIGRAVITY_TOKEN");
    expect(BRIDGE_TOKEN_ENV_KEYS).toContain("NEXTING_HERMES_TOKEN");
    expect(BRIDGE_TOKEN_ENV_KEYS).toContain("NEXTING_OPENCLAW_TOKEN");
    const cleaned = withoutBridgeTokens({
      PATH: "/usr/bin",
      NEXTING_ANTIGRAVITY_TOKEN: "tok-a",
      NEXTING_HERMES_TOKEN: "tok-h",
      NEXTING_OPENCLAW_TOKEN: "tok-o",
      NEXTING_SECRETS_FD: "4",
    });
    expect(cleaned.PATH).toBe("/usr/bin");
    expect(cleaned.NEXTING_ANTIGRAVITY_TOKEN).toBeUndefined();
    expect(cleaned.NEXTING_HERMES_TOKEN).toBeUndefined();
    expect(cleaned.NEXTING_OPENCLAW_TOKEN).toBeUndefined();
    expect(cleaned.NEXTING_SECRETS_FD).toBeUndefined();
  });

  it("strips host ANTIGRAVITY_* session vars when spawning agy acp and classifies auth refusal on session/new", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kr2-agy-hardening-"));
    const envDump = path.join(dir, "child-env.json");
    const modeFile = path.join(dir, "mode.txt");
    const fakeAgy = path.join(dir, "fake-agy.mjs");
    fs.writeFileSync(modeFile, "auth_required");
    fs.writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
if (process.argv.includes("--version")) { console.log("1.5.25"); process.exit(0); }
if (process.argv.includes("--help")) { console.log("Usage of antigravity:"); process.exit(0); }
const leaked = Object.keys(process.env).filter(k => k.startsWith("ANTIGRAVITY_") || k === "NEXTING_ANTIGRAVITY_TOKEN");
fs.writeFileSync(${JSON.stringify(envDump)}, JSON.stringify(leaked));
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" }, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } } });
  } else if (req.method === "session/new") {
    const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
    if (mode === "auth_required") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "Authentication required" } });
    } else {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32603, message: "internal_failure" } });
    }
  }
});
`,
      { mode: 0o755 },
    );

    vi.stubEnv("NEXTING_ANTIGRAVITY_BIN", fakeAgy);
    vi.stubEnv("NEXTING_ANTIGRAVITY_TOKEN", "bridge-secret-token");
    vi.stubEnv("ANTIGRAVITY_LS_ADDRESS", "localhost:65535");
    vi.stubEnv("ANTIGRAVITY_CSRF_TOKEN", "csrf-host-token");
    vi.stubEnv("ANTIGRAVITY_CONVERSATION_ID", "host-conversation-id");

    const events: Array<Record<string, unknown>> = [];
    const sessions = createAcpSessions("antigravity", frame => events.push(frame));
    try {
      await sessions.dispatch({ type: "gb_session_new", requestId: "req-auth", cwd: dir });
      expect(JSON.parse(fs.readFileSync(envDump, "utf8"))).toEqual([]);
      expect(events.at(-1)?.payload).toEqual({
        requestId: "req-auth",
        ok: false,
        error: "acp_provider_auth_required",
      });

      fs.writeFileSync(modeFile, "generic_error");
      await sessions.dispatch({ type: "gb_session_new", requestId: "req-err", cwd: dir });
      expect(events.at(-1)?.payload).toEqual({
        requestId: "req-err",
        ok: false,
        error: "acp_create_unavailable",
      });
    } finally {
      sessions.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects Antigravity OAuth token file and Gemini API keys in checkSignIn while preserving unknown default", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kr2-agy-signin-"));
    try {
      const ctx = (patch: Partial<ReadinessContext> = {}): ReadinessContext => ({
        home: root,
        env: {},
        platform: "darwin",
        keychainHas: () => false,
        ...patch,
      });
      expect(checkSignIn("antigravity", ctx()).state).toBe("unknown");
      expect(checkSignIn("antigravity", ctx({ env: { GEMINI_API_KEY: "synthetic" } })).state).toBe("signed_in");
      const tokenDir = path.join(root, ".gemini", "antigravity-cli");
      fs.mkdirSync(tokenDir, { recursive: true });
      fs.writeFileSync(path.join(tokenDir, "antigravity-oauth-token"), "{}");
      expect(checkSignIn("antigravity", ctx()).state).toBe("signed_in");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
