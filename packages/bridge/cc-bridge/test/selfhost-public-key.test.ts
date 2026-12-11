import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { announcingPublicKey, PUBLIC_KEY_FILE } from "../src/selfhost-cli.js";
import { generateDeviceKeyPair, type DeviceKeyPair } from "../src/e2e/crypto.js";
import { selfHostedServerOrigin, isReservedProductionHost } from "../src/bridge-profile.js";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true }); });
function folder(): string { const value = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-key-")); folders.push(value); return value; }

describe("self-hosted bridge public key announcement", () => {
  it("writes only the public key, on first load and on creation, and leaves other members bound to the store", () => {
    const directory = folder();
    const file = path.join(directory, PUBLIC_KEY_FILE);
    let stored: DeviceKeyPair | null = null;
    const store = { load: () => stored, save(kp: DeviceKeyPair) { stored = kp; }, marker: 0, mark() { this.marker++; return this.marker; } };
    const wrapped = announcingPublicKey(store, file, { engine: "cc", bridgeId: "bridge-1" });
    expect(wrapped.load()).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
    const pair = generateDeviceKeyPair();
    wrapped.save(pair);
    const written = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(written).toEqual({ version: 1, engine: "cc", bridgeId: "bridge-1", publicKey: pair.publicKeyB64 });
    expect(fs.readFileSync(file, "utf8")).not.toContain(pair.privateKeyB64);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.rmSync(file);
    expect(wrapped.load()).toBe(pair);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).publicKey).toBe(pair.publicKeyB64);
    expect(wrapped.mark()).toBe(1);
    expect(store.marker).toBe(1);
  });

  it("allows exactly the configured hosted relay origin under a production name", () => {
    expect(() => selfHostedServerOrigin("https://test-hosted-relay.nexting.ai", {})).toThrow();
    expect(selfHostedServerOrigin("https://test-hosted-relay.nexting.ai", { NEXTING_AGENT_CONTROL_HOSTED_ORIGIN: "https://test-hosted-relay.nexting.ai" })).toBe("https://test-hosted-relay.nexting.ai");
    expect(() => selfHostedServerOrigin("https://nexting.ai", { NEXTING_AGENT_CONTROL_HOSTED_ORIGIN: "https://test-hosted-relay.nexting.ai" })).toThrow();
    expect(() => selfHostedServerOrigin("http://test-hosted-relay.nexting.ai", { NEXTING_AGENT_CONTROL_HOSTED_ORIGIN: "http://test-hosted-relay.nexting.ai" })).toThrow();
    expect(selfHostedServerOrigin("https://relay.example.com", {})).toBe("https://relay.example.com");
  });

  it("refuses Nexting's product hosts even when the hosted relay variable names them", () => {
    for (const host of ["nexting.ai", "api.nexting.ai", "bridge.nexting.ai", "media.nexting.ai", "pinclaw.ai", "api.pinclaw.ai", "bridge.pinclaw.ai", "media.pinclaw.ai", "API.Nexting.AI."]) {
      const origin = `https://${host}`;
      expect(() => selfHostedServerOrigin(origin, { NEXTING_AGENT_CONTROL_HOSTED_ORIGIN: new URL(origin).origin }), host).toThrow();
      expect(isReservedProductionHost(host), host).toBe(true);
    }
    expect(isReservedProductionHost("test-hosted-relay.nexting.ai")).toBe(false);
    expect(isReservedProductionHost("api.nexting.ai.example.test")).toBe(false);
  });
});
