import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CursorAcpClient } from "../src/cursor/acp-client.js";
import type { CursorCapabilitySnapshot } from "../src/cursor/acp-capabilities.js";
import { discoverCursorSessions } from "../src/cursor/cursor-catalog.js";

const roots: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexting-cursor-catalog-"));
  roots.push(root);
  return root;
}

function capabilities(overrides: Partial<CursorCapabilitySnapshot["supports"]> = {}): CursorCapabilitySnapshot {
  return {
    protocolVersion: 1,
    authMethodIds: [],
    modeIds: [],
    modelIds: [],
    supports: {
      list: true,
      resume: true,
      load: true,
      close: true,
      cancel: true,
      images: false,
      sessionInfoUpdate: true,
      worktree: false,
      ...overrides,
    },
    revision: "a".repeat(64),
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("Cursor session catalog", () => {
  const nativeId = "1a2b3c4d-1234-4abc-8def-123456789abc";
  function nativeMetadata(directory = nativeId, metadata: Record<string, unknown> = {}) {
    const root = tempRoot();
    const workspace = path.join(root, "workspace");
    const sessions = path.join(root, "sessions");
    fs.mkdirSync(workspace); fs.mkdirSync(path.join(sessions, directory), { recursive: true });
    const file = path.join(sessions, directory, "meta.json");
    // Exact metadata shape written by the installed Cursor ACP CLI. The
    // canonical UUID belongs to the directory, not an invented metadata field.
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, cwd: workspace, title: "Native session", ...metadata }));
    const client = { listSessions: vi.fn(), loadSession: vi.fn(async () => undefined), resumeSession: vi.fn(async () => undefined) };
    return { root, workspace, sessions, file, client };
  }

  it("does not probe a discovered external thread by loading or resuming it", async () => {
    const f = nativeMetadata();
    await expect(discoverCursorSessions({ client: f.client, acpSessionsRoot: f.sessions,
      capabilities: capabilities({ list: false }) })).resolves.toEqual([]);
    expect(f.client.loadSession).not.toHaveBeenCalled();
    expect(f.client.resumeSession).not.toHaveBeenCalled();
  });

  it.each(["load", "resume"] as const)("admits native v1 metadata without sessionId only after ACP %s confirms the canonical directory", async method => {
    const f = nativeMetadata();
    await expect(discoverCursorSessions({ ownsSession: () => true, client: f.client, acpSessionsRoot: f.sessions,
      capabilities: capabilities({ list: false, load: method === "load", resume: method === "resume" }),
    })).resolves.toEqual([{ sessionId: nativeId, cwd: fs.realpathSync(f.workspace), title: "Native session", source: "filesystem", verified: true }]);
    expect(f.client[method === "load" ? "loadSession" : "resumeSession"]).toHaveBeenCalledWith({ sessionId: nativeId, cwd: fs.realpathSync(f.workspace) });
    expect(f.client[method === "load" ? "resumeSession" : "loadSession"]).not.toHaveBeenCalled();
  });

  it.each([
    { schemaVersion: undefined }, { schemaVersion: 0 }, { schemaVersion: 2 }, { schemaVersion: "1" }, { schemaVersion: null },
    { sessionId: "other-session" }, { sessionId: null }, { sessionId: "" }, { sessionId: ` ${nativeId} ` },
    { schemaVersion: 2, sessionId: nativeId },
  ])("rejects unsupported versions and explicit identity conflicts before ACP: %j", async metadata => {
    const f = nativeMetadata(nativeId, metadata);
    await expect(discoverCursorSessions({ ownsSession: () => true, client: f.client, capabilities: capabilities({ list: false }), acpSessionsRoot: f.sessions })).resolves.toEqual([]);
    expect(f.client.loadSession).not.toHaveBeenCalled(); expect(f.client.resumeSession).not.toHaveBeenCalled();
  });

  it.each(["not-a-uuid", nativeId.toUpperCase(), nativeId.replace("-4abc-", "-7abc-"), nativeId.replace("-8def-", "-7def-"), `${nativeId}.backup`])(
    "never infers native identity from a noncanonical directory: %s", async directory => {
      const f = nativeMetadata(directory);
      await expect(discoverCursorSessions({ ownsSession: () => true, client: f.client, capabilities: capabilities({ list: false }), acpSessionsRoot: f.sessions })).resolves.toEqual([]);
      expect(f.client.loadSession).not.toHaveBeenCalled();
    },
  );

  it("keeps v1 metadata without a successful ACP load out of the catalog", async () => {
    const f = nativeMetadata(); f.client.loadSession.mockRejectedValue(new Error("native session unavailable"));
    await expect(discoverCursorSessions({ ownsSession: () => true, client: f.client, capabilities: capabilities({ list: false }), acpSessionsRoot: f.sessions })).resolves.toEqual([]);
    expect(f.client.loadSession).toHaveBeenCalledTimes(1);
    f.client.loadSession.mockClear();
    await expect(discoverCursorSessions({ ownsSession: () => true, client: f.client, capabilities: capabilities({ list: false, load: false, resume: false }), acpSessionsRoot: f.sessions })).resolves.toEqual([]);
    expect(f.client.loadSession).not.toHaveBeenCalled(); expect(f.client.resumeSession).not.toHaveBeenCalled();
  });

  it.each(["metadata", "directory", "root"] as const)("rejects a symlinked native %s before ACP", async target => {
    const f = nativeMetadata();
    const source = target === "metadata" ? f.file : target === "directory" ? path.dirname(f.file) : f.sessions;
    const moved = path.join(f.root, `moved-${target}`);
    fs.renameSync(source, moved); fs.symlinkSync(moved, source, target === "metadata" ? "file" : "junction");
    await expect(discoverCursorSessions({ ownsSession: () => true, client: f.client, capabilities: capabilities({ list: false }), acpSessionsRoot: f.sessions })).resolves.toEqual([]);
    expect(f.client.loadSession).not.toHaveBeenCalled();
  });

  it.each(["relative", "missing", "file"] as const)("rejects invalid native cwd %s before ACP", async kind => {
    const f = nativeMetadata();
    fs.writeFileSync(f.file, JSON.stringify({ schemaVersion: 1, cwd: kind === "relative" ? "workspace" : kind === "missing" ? path.join(f.root, "missing") : f.file }));
    await expect(discoverCursorSessions({ ownsSession: () => true, client: f.client, capabilities: capabilities({ list: false }), acpSessionsRoot: f.sessions })).resolves.toEqual([]);
    expect(f.client.loadSession).not.toHaveBeenCalled();
  });

  it("prefers paginated ACP session/list and never touches the fallback root", async () => {
    const listSessions = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [{ sessionId: "s-1", cwd: "/repo", title: "One" }],
        nextCursor: "page-2",
      })
      .mockResolvedValueOnce({
        sessions: [{ sessionId: "s-2", cwd: "/repo", title: "Two" }],
      });
    const client = { listSessions } as unknown as CursorAcpClient;

    await expect(
      discoverCursorSessions({ ownsSession: () => true,
        client,
        capabilities: capabilities(),
        acpSessionsRoot: path.join(tempRoot(), "does-not-exist"),
      }),
    ).resolves.toEqual([
      expect.objectContaining({ sessionId: "s-1", source: "acp-list", verified: true }),
      expect.objectContaining({ sessionId: "s-2", source: "acp-list", verified: true }),
    ]);
    expect(listSessions.mock.calls).toEqual([[undefined], ["page-2"]]);
  });

  it("falls back only to owned direct children with bounded metadata and ACP proof", async () => {
    const root = tempRoot();
    const workspace = path.join(root, "workspace");
    const sessions = path.join(root, "sessions");
    fs.mkdirSync(workspace);
    fs.mkdirSync(sessions);
    const valid = path.join(sessions, "valid-session");
    fs.mkdirSync(valid);
    fs.writeFileSync(
      path.join(valid, "meta.json"),
      JSON.stringify({ sessionId: "valid-session", cwd: workspace, title: "Verified" }),
    );
    const oversized = path.join(sessions, "oversized");
    fs.mkdirSync(oversized);
    fs.writeFileSync(path.join(oversized, "meta.json"), "x".repeat(70_000));
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(
      path.join(outside, "meta.json"),
      JSON.stringify({ sessionId: "escape", cwd: workspace }),
    );
    fs.symlinkSync(outside, path.join(sessions, "escape"));

    const loadSession = vi.fn(async () => undefined);
    const client = { loadSession } as unknown as CursorAcpClient;
    const entries = await discoverCursorSessions({ ownsSession: () => true,
      client,
      capabilities: capabilities({ list: false }),
      acpSessionsRoot: sessions,
    });

    expect(entries).toEqual([
      expect.objectContaining({
        sessionId: "valid-session",
        cwd: fs.realpathSync(workspace),
        source: "filesystem",
        verified: true,
      }),
    ]);
    expect(loadSession).toHaveBeenCalledTimes(1);
  });

  it("rejects owner mismatches and candidates that ACP cannot load", async () => {
    const root = tempRoot();
    const workspace = path.join(root, "workspace");
    const sessions = path.join(root, "sessions");
    fs.mkdirSync(workspace);
    fs.mkdirSync(sessions);
    fs.mkdirSync(path.join(sessions, "s-1"));
    fs.writeFileSync(
      path.join(sessions, "s-1", "meta.json"),
      JSON.stringify({ sessionId: "s-1", cwd: workspace }),
    );
    const client = {
      loadSession: vi.fn(async () => {
        throw new Error("not loadable");
      }),
    } as unknown as CursorAcpClient;

    await expect(
      discoverCursorSessions({ ownsSession: () => true,
        client,
        capabilities: capabilities({ list: false }),
        acpSessionsRoot: sessions,
      }),
    ).resolves.toEqual([]);
    await expect(
      discoverCursorSessions({ ownsSession: () => true,
        client,
        capabilities: capabilities({ list: false }),
        acpSessionsRoot: sessions,
        ownerUid: (process.getuid?.() ?? 0) + 1,
      }),
    ).resolves.toEqual([]);
  });
});
