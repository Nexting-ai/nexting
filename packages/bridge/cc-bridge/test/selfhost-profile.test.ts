import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bridgeStateDir, selfHostedServerOrigin, assertSelfHostedAccountScope, profileControlFetch } from "../src/bridge-profile.js";
import { parseSelfHostedConnection, selfHostedBridgeUrl, canonicalStateRoot, prepareSelfHostedState, readSelfHostedConnection, configureSelfHostedEnvironment } from "../src/selfhost/config.js";
import { resolveCodexControlSocketPathFrom } from "../src/codex-daemon-transport.js";
import { isTrustedMediaUrl } from "../src/cc-media-localize.js";
import { E2EPolicyState } from "../src/e2e/policy.js";
import { bridgeConfigPath } from "../src/config-io.js";
import { bridgeOwnedMediaDirs } from "../src/cc-user-attachments.js";
import { writeCodexMcpConfig, removeAllCodexMcpConfig, scrubLegacyBusTokenConfigs, buildStdioDeviceMcpServers } from "../src/mcp-config.js";
import { createLazyBusRelay } from "../src/bus-relay.js";
import { createMediaDownloader } from "../src/media-hydrator.js";
import { createClaudeAdapter } from "../src/engine/claude-adapter.js";
import { translateChildEvent } from "../src/stream-translate.js";

const temporary: string[] = [];
const temp = () => { const root = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-profile-")); temporary.push(root); return root; };
const bundle = { version: 1, serverUrl: "https://agents.example.test", accountScope: "selfhost:test", bridges: {
  cc: { engine: "cc", token: "test-credential", bridgeId: "bridge-cc", accountDeviceId: "computer-test" },
} };
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); for (const root of temporary.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe("isolated self-hosted profile", () => {
  it("preserves official defaults and routes all selected state under the explicit profile", () => {
    const home = temp();
    expect(bridgeConfigPath("codex", home)).toBe(path.join(home, ".nexting", "codex-bridge.json"));
    const isolated = temp(); vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", isolated);
    expect(bridgeConfigPath("codex", home)).toBe(path.join(isolated, "codex-bridge.json"));
    expect(bridgeOwnedMediaDirs(home)).toEqual([path.join(isolated, "cc-media"), path.join(isolated, "e2e-media")]);
    expect(() => bridgeStateDir(home, { NEXTING_SELF_HOSTED_STATE_DIR: path.join(home, ".nexting", "selfhost") })).toThrow("overlaps");
    expect(() => bridgeStateDir(home, { NEXTING_SELF_HOSTED_STATE_DIR: home })).toThrow("overlaps");
  });

  it("rejects a symlink into official state before creating anything", () => {
    const home = temp(); fs.mkdirSync(path.join(home, ".nexting"));
    fs.symlinkSync(path.join(home, ".nexting"), path.join(home, "alias"));
    expect(() => canonicalStateRoot(path.join(home, "alias", "new"), home)).toThrow("overlaps");
    expect(fs.readdirSync(path.join(home, ".nexting"))).toEqual([]);
  });

  it("isolates tenants and engines and refuses permissive credential files", () => {
    const connection = parseSelfHostedConnection(bundle, "cc");
    const root = temp();
    const state = prepareSelfHostedState(root, connection);
    expect(state).not.toBe(prepareSelfHostedState(root, { ...connection, accountScope: "selfhost:other" }));
    expect(state).not.toBe(prepareSelfHostedState(root, { ...connection, engine: "grok" }));
    const file = path.join(root, "config.json"); fs.writeFileSync(file, JSON.stringify(bundle), { mode: 0o600 });
    expect(readSelfHostedConnection(file, "cc")).toEqual(connection);
    if (process.platform !== "win32") { fs.chmodSync(file, 0o644); expect(() => readSelfHostedConnection(file, "cc")).toThrow("owner_only"); }
    expect(selfHostedBridgeUrl(connection)).toBe("wss://agents.example.test/cc-bridge/connect");
    expect(() => parseSelfHostedConnection(bundle, "dsh")).toThrow("selfhost_config_invalid");
    expect(() => parseSelfHostedConnection(bundle, "not-a-desktop-engine")).toThrow("engine_invalid");
  });

  it("keeps a computer-hosted bridge identity stable when the public tunnel address changes", () => {
    const local = { ...bundle, serverUrl: "http://127.0.0.1:7799" };
    const first = parseSelfHostedConnection({ ...local, publicServerUrl: "https://first-name.trycloudflare.com" }, "cc");
    const second = parseSelfHostedConnection({ ...local, publicServerUrl: "https://second-name.trycloudflare.com" }, "cc");
    expect(first.publicServerUrl).toBe("https://first-name.trycloudflare.com");
    const root = temp();
    expect(prepareSelfHostedState(root, first)).toBe(prepareSelfHostedState(root, second));
    expect(selfHostedBridgeUrl(first)).toBe("ws://127.0.0.1:7799/cc-bridge/connect");
    expect(() => parseSelfHostedConnection({ ...local, publicServerUrl: "http://127.0.0.1:9" }, "cc")).toThrow("requires_https");
    const env: NodeJS.ProcessEnv = {};
    configureSelfHostedEnvironment(first, path.join(root, "state"), env);
    const media = "/selfhost/media/00000000-0000-4000-8000-000000000000/" + "a".repeat(43);
    const fetchCalls: string[] = [];
    const guarded = profileControlFetch(async (input) => { fetchCalls.push(String(input)); return new Response("ok"); }, env);
    return Promise.all([guarded("https://first-name.trycloudflare.com" + media), guarded("http://127.0.0.1:7799" + media)])
      .then(async () => {
        await expect(guarded("https://second-name.trycloudflare.com" + media)).rejects.toThrow("origin_rejected");
        // Public-origin media is read over loopback: no public DNS or hairpin.
        expect(fetchCalls).toEqual(["http://127.0.0.1:7799" + media, "http://127.0.0.1:7799" + media]);
        const downloaded: string[] = [];
        vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", env.NEXTING_SELF_HOSTED_STATE_DIR!);
        vi.stubEnv("NEXTING_SELF_HOSTED_MEDIA_ORIGIN", "http://127.0.0.1:7799");
        vi.stubEnv("NEXTING_SELF_HOSTED_PUBLIC_ORIGIN", "https://first-name.trycloudflare.com");
        await createMediaDownloader({ fetchImpl: (async (input: string) => { downloaded.push(input); return new Response(new Uint8Array([1])); }) as unknown as typeof fetch })("https://first-name.trycloudflare.com" + media, 1000);
        expect(downloaded).toEqual(["http://127.0.0.1:7799" + media]);
        vi.unstubAllEnvs();
        configureSelfHostedEnvironment(parseSelfHostedConnection(local, "cc"), path.join(root, "state"), env);
        await expect(guarded("https://first-name.trycloudflare.com" + media)).rejects.toThrow("origin_rejected");
      });
  });

  it("requires an explicit secure server and never accepts an official production origin", () => {
    expect(selfHostedServerOrigin("http://127.0.0.1:7654")).toBe("http://127.0.0.1:7654");
    for (const url of ["http://192.168.1.2", "https://user:pass@example.test", "https://example.test/path", "https://api.nexting.ai", "https://example.test/#secret"]) {
      expect(() => selfHostedServerOrigin(url)).toThrow();
    }
  });

  it("cannot inherit official managed credentials or a Codex daemon socket", () => {
    const state = temp();
    const env = { NEXTING_CC_TOKEN: "official", NEXTING_SECRETS_FD: "3", NEXTING_BRIDGE_DISTRIBUTION: "nexting-mac-managed",
      CODEX_HOME: "/official/home", NEXTING_CODEX_APP_SERVER_SOCKET: "/official/socket", CODEX_APP_SERVER_CONTROL_SOCKET: "/official/fallback" };
    configureSelfHostedEnvironment({ ...parseSelfHostedConnection(bundle, "cc"), engine: "codex" }, state, env);
    expect(env.NEXTING_CC_TOKEN).toBeUndefined();
    expect(env.NEXTING_SECRETS_FD).toBeUndefined();
    expect(env.NEXTING_BRIDGE_DISTRIBUTION).toBeUndefined();
    expect(resolveCodexControlSocketPathFrom({ env })).toBe(path.join(state, "codex-home", "app-server-control", "app-server-control.sock"));
    expect(Object.values(env)).not.toContain("test-credential");
  });

  it("pins media to one origin and refuses redirects; nothing is trusted without the profile", async () => {
    expect(isTrustedMediaUrl("https://media.nexting.ai/a")).toBe(false);
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", temp()); vi.stubEnv("NEXTING_SELF_HOSTED_MEDIA_ORIGIN", "http://127.0.0.1:7654");
    expect(isTrustedMediaUrl("http://127.0.0.1:7654/media/a")).toBe(true);
    for (const url of ["http://127.0.0.1:7655/media/a", "https://media.nexting.ai/a", "http://user@127.0.0.1:7654/a", "http://127.0.0.1:7654/a#fragment"]) expect(isTrustedMediaUrl(url)).toBe(false);
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } }));
    const download = createMediaDownloader({ fetchImpl: fetchImpl as typeof fetch });
    expect(await download("https://untrusted.test/a", 500)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    await download("http://127.0.0.1:7654/media/a", 500);
    expect(fetchImpl).toHaveBeenCalledWith("http://127.0.0.1:7654/media/a", expect.objectContaining({ redirect: "error" }));
  });

  it("pins credential-bearing control requests without changing the default transport", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}"));
    expect(profileControlFetch(fetchImpl)).toBe(fetchImpl);
    const env = { NEXTING_SELF_HOSTED_STATE_DIR: temp(), NEXTING_SELF_HOSTED_MEDIA_ORIGIN: "https://example.test" };
    const guarded = profileControlFetch(fetchImpl, env);
    await expect(guarded("https://api.nexting.ai/api/v1/e2e/policy")).rejects.toThrow("origin_rejected");
    expect(fetchImpl).not.toHaveBeenCalled();
    await guarded("https://example.test/api/v1/e2e/policy", { headers: { authorization: "Bearer fixture" }, redirect: "follow" });
    expect(fetchImpl).toHaveBeenCalledWith("https://example.test/api/v1/e2e/policy", expect.objectContaining({ redirect: "error" }));
  });

  it("cannot downgrade encryption or silently change the account namespace", () => {
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", temp()); vi.stubEnv("NEXTING_SELF_HOSTED_ACCOUNT_SCOPE", "selfhost:test");
    const policy = new E2EPolicyState(false);
    expect(policy.snapshot().enabled).toBe(true);
    expect(policy.apply(false, 10)).toBe(false);
    expect(policy.apply(true, 1)).toBe(true);
    expect(() => assertSelfHostedAccountScope("selfhost:foreign")).toThrow("scope_mismatch");
    expect(() => assertSelfHostedAccountScope("selfhost:test")).not.toThrow();
  });

  it("routes Claude questions through the encrypted native control path", () => {
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", temp());
    const frame = { type: "control_request", request_id: "question", request: {
      subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [{ question: "private question" }] },
    } };
    // No adapter-side HTTP question round trip exists in this distribution.
    expect("onControlRequest" in createClaudeAdapter()).toBe(false);
    expect(translateChildEvent(frame)).toContainEqual(expect.objectContaining({ type: "control_request", toolName: "AskUserQuestion", input: frame.request.input }));
  });

  it("never mutates official MCP config or enables device proxy", async () => {
    const home = temp(); fs.mkdirSync(path.join(home, ".codex"));
    const file = path.join(home, ".codex", "config.toml"); const original = "# >>> pinclaw-device retained >>>\ntoken = 'private'\n# <<< pinclaw-device retained <<<\n";
    fs.writeFileSync(file, original);
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", temp());
    writeCodexMcpConfig({ engine: "codex", sessionId: "s", home, cloudUrl: "http://127.0.0.1", busToken: "secret" });
    removeAllCodexMcpConfig(home);
    expect(scrubLegacyBusTokenConfigs({ home })).toEqual({ removedFiles: 0, strippedCodexBlocks: 0 });
    expect(fs.readFileSync(file, "utf8")).toBe(original);
    expect(buildStdioDeviceMcpServers({ engine: "cursor", sessionId: "s", cloudUrl: "http://127.0.0.1", busToken: "secret" })).toEqual([]);
    expect(createLazyBusRelay({ cloudUrl: "http://127.0.0.1", token: "secret", engine: "cc", home, log() {} })).toBeUndefined();
  });
});
