import { expect, test } from "vitest";
import { buildSnapshot, stampClaudeControlAvailability, stampCodexControlAvailability } from "../src/bridge.js";
import { EnvelopeCodec, e2eFrameManifestV2 } from "../src/e2e/codec.js";
import { generateDeviceKeyPair } from "../src/e2e/crypto.js";
import { SessionKeyStore, memorySessionKeyPersistence } from "../src/e2e/key-store.js";
import type { SessionInfo } from "../src/types.js";
import { BrowserCodec } from "../../../../apps/web/src/crypto.js";

function session(): SessionInfo {
  return {
    sessionId: "20000000-0000-4000-8000-000000000001", projectPath: "-synthetic", cwd: "/synthetic",
    status: "idle", source: "claude_code", title: null, nameSource: null, summary: null,
    lastActiveAt: "2026-11-15T00:00:00.000Z", firstMessageAt: null, lastAgentMessageAt: null,
    recentMessages: [], totalMessages: 0, titleRevision: undefined, titleUpdatedAt: undefined,
  };
}
const routing = { peerRevision: 1, keyRevisionFor: () => 1 };

test("selfhost Claude marks only sessions running elsewhere and authenticates the reason", async () => {
  const busy = session();
  const idle = { ...session(), sessionId: "20000000-0000-4000-8000-000000000002" };
  const rows = [busy, idle];
  expect(stampClaudeControlAvailability(rows, null)).toBe(rows);
  const stamped = stampClaudeControlAvailability(rows, id => id === busy.sessionId);
  expect(stamped[0]).toEqual({ ...busy, controlDisabledReason: "cc_session_active_elsewhere" });
  expect(stamped[1]).toBe(idle);
  expect(busy).not.toHaveProperty("controlDisabledReason");
  // The other process ended: the stale reason clears on the next snapshot.
  expect(stampClaudeControlAvailability(stamped, () => false)).toEqual(rows);
  const identity = generateDeviceKeyPair();
  const keys = new SessionKeyStore({ load: () => identity, save() {} }, { engine: "cc", accountScope: "synthetic", persistence: memorySessionKeyPersistence() });
  const epoch = "20000000-0000-4000-8000-000000000099";
  const codec = new EnvelopeCodec(keys, () => true, "synthetic-bridge", epoch);
  for (const row of rows) keys.cekFor(row.sessionId);
  const wire = codec.encryptOutbound(buildSnapshot(stamped, routing)) as Record<string, unknown>;
  const browser = () => new BrowserCodec(async id => keys.cekFor(id), "synthetic-browser", async () => 1);
  const opened = await browser().decrypt(wire, "synthetic-bridge", epoch);
  expect((opened.sessions as Array<Record<string, unknown>>)[0]).toMatchObject({ sessionId: busy.sessionId, controlDisabledReason: "cc_session_active_elsewhere", recentMessages: [] });
  expect((opened.sessions as Array<Record<string, unknown>>)[1]).not.toHaveProperty("controlDisabledReason");
  const changed = structuredClone(wire) as { sessions: Array<Record<string, unknown>> };
  delete changed.sessions[0].controlDisabledReason;
  await expect(browser().decrypt(changed, "synthetic-bridge", epoch)).rejects.toThrow();
});

test("only the self-hosted Desktop execution route restricts control, independently of history metadata", () => {
  const hosted = { ...session(), sessionId: "hosted", source: "codex" as const };
  const managed = { ...session(), sessionId: "managed", source: "codex" as const, openIn: "desktop-app" as const };
  const rows = [hosted, managed];
  expect(stampCodexControlAvailability(rows, false, () => { throw new Error("official must not probe"); })).toBe(rows);
  const stamped = stampCodexControlAvailability(rows, true, id => id === "hosted");
  expect(stamped[0]).toEqual({ ...hosted, controlDisabledReason: "codex_desktop_control_disabled_for_selfhost" });
  expect(stamped[1]).toBe(managed);
  expect(hosted).not.toHaveProperty("controlDisabledReason");
  expect(stampCodexControlAvailability(stamped, true, () => false)).toEqual(rows);
});

test("self-hosted Desktop control reason is authenticated without hiding the session or history", async () => {
  const identity = generateDeviceKeyPair();
  const keys = new SessionKeyStore({ load: () => identity, save() {} }, { engine: "codex", accountScope: "synthetic", persistence: memorySessionKeyPersistence() });
  const epoch = "20000000-0000-4000-8000-000000000099";
  const codec = new EnvelopeCodec(keys, () => true, "synthetic-bridge", epoch);
  const row = { ...session(), source: "codex" as const, controlDisabledReason: "codex_desktop_control_disabled_for_selfhost" as const };
  keys.cekFor(row.sessionId);
  const wire = codec.encryptOutbound(buildSnapshot([row], routing)) as Record<string, unknown>;
  const browser = () => new BrowserCodec(async id => keys.cekFor(id), "synthetic-browser", async () => 1);
  const opened = await browser().decrypt(wire, "synthetic-bridge", epoch);
  if (!Array.isArray(opened.sessions)) throw new Error("expected decrypted session rows");
  expect(opened.sessions[0].controlDisabledReason).toBe(row.controlDisabledReason);
  expect(opened.sessions[0].sessionId).toBe(row.sessionId);
  expect(opened.sessions[0].recentMessages).toEqual([]);
  for (const mode of ["remove", "replace"]) {
    const changed = structuredClone(wire) as { sessions: Array<Record<string, unknown>> };
    if (mode === "remove") delete changed.sessions[0]!.controlDisabledReason;
    else changed.sessions[0]!.controlDisabledReason = "different_reason";
    await expect(browser().decrypt(changed, "synthetic-bridge", epoch)).rejects.toThrow();
  }
});

test("snapshot materializes only the two known optional title omissions without mutating native discovery", () => {
  const original = session();
  const frame = buildSnapshot([original]);
  expect(Object.hasOwn(frame.sessions[0], "titleRevision")).toBe(false);
  expect(Object.hasOwn(frame.sessions[0], "titleUpdatedAt")).toBe(false);
  expect(Object.hasOwn(original, "titleRevision")).toBe(true);
  expect(Object.hasOwn(original, "titleUpdatedAt")).toBe(true);
  expect(original.titleRevision).toBeUndefined();
  // Official plaintext wire behavior already omitted these undefined fields.
  expect(JSON.parse(JSON.stringify(frame))).toEqual(JSON.parse(JSON.stringify({ type: "cc_snapshot", sessions: [original] })));
  expect(() => e2eFrameManifestV2(frame)).not.toThrow();
  // Do not relax the canonicalizer globally for unrelated producer mistakes.
  expect(() => e2eFrameManifestV2({ type: "cc_snapshot", sessions: [original] })).toThrow("E2E canonical frame is malformed");
});

test.each([
  { titleRevision: "revision-1", titleUpdatedAt: "2026-11-15T00:00:00.000Z" },
  { titleRevision: "revision-1", titleUpdatedAt: undefined },
  { titleRevision: undefined, titleUpdatedAt: "2026-11-15T00:00:00.000Z" },
])("snapshot preserves present title metadata through native and browser authentication: %j", async metadata => {
  const identity = generateDeviceKeyPair();
  const keys = new SessionKeyStore({ load: () => identity, save() {} }, { engine: "cc", accountScope: "synthetic", persistence: memorySessionKeyPersistence() });
  const epoch = "20000000-0000-4000-8000-000000000099";
  const codec = new EnvelopeCodec(keys, () => true, "synthetic-bridge", epoch);
  const row = { ...session(), ...metadata };
  keys.cekFor(row.sessionId);
  const wire = codec.encryptOutbound(buildSnapshot([row], routing)) as Record<string, unknown>;
  const browser = () => new BrowserCodec(async id => keys.cekFor(id), "synthetic-browser", async () => 1);
  const opened = await browser().decrypt(wire, "synthetic-bridge", epoch);
  if (!Array.isArray(opened.sessions)) throw new Error("expected decrypted session rows");
  expect(opened.sessions[0]).toEqual({ ...JSON.parse(JSON.stringify(row)), e2eKeyRevision: 1, projectRevision: expect.any(String) });
  const changed = structuredClone(wire) as { sessions: Array<Record<string, unknown>> };
  changed.sessions[0]!.titleRevision = "tampered-revision";
  await expect(browser().decrypt(changed, "synthetic-bridge", epoch)).rejects.toThrow();
});

test.each([
  { unexpectedPrivateField: "/synthetic/private" },
  { unexpectedPrivateField: undefined },
  { totalMessages: Number.NaN },
  { titleRevision: 1n },
  { titleUpdatedAt: Number.POSITIVE_INFINITY },
])("known omission handling retains strict rejection of unsupported metadata: %p", metadata => {
  const identity = generateDeviceKeyPair();
  const keys = new SessionKeyStore({ load: () => identity, save() {} }, { engine: "cc", accountScope: "synthetic", persistence: memorySessionKeyPersistence() });
  const codec = new EnvelopeCodec(keys, () => true, "synthetic-bridge");
  const row = { ...session(), ...metadata } as unknown as SessionInfo;
  keys.cekFor(row.sessionId);
  const frame = buildSnapshot([row], routing);
  for (const key of Object.keys(metadata)) expect(Object.hasOwn(frame.sessions[0], key)).toBe(true);
  expect(() => codec.encryptOutbound(frame)).toThrow();
});
