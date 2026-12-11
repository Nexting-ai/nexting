import { describe, expect, it, vi } from "vitest";
import { createCursorAdapter } from "../src/cursor/cursor-adapter.js";
import { normalizeCursorCapabilities } from "../src/cursor/acp-capabilities.js";
import type { CursorAcpClient } from "../src/cursor/acp-client.js";
import type { CursorProtectedEvent } from "../src/cursor/acp-events.js";
import type { TranslatedFrame } from "../src/stream-translate.js";
import { cursorControl, cursorControlResult, type CursorControlAction } from "../../../../apps/web/src/cursor.js";

const capabilities = normalizeCursorCapabilities({ agentInfo: { name: "Synthetic Cursor", version: "1" }, authMethods: [],
  agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {} } } });
const sessionId = "synthetic-session";
const control = (requestId: string, kind: "permission" | "question" | "plan" = "permission"): CursorProtectedEvent => ({
  v: 1, kind, sessionId, requestId, intentId: "synthetic-turn", payload: { title: "Synthetic request", options: [{ optionId: "allow", name: "Allow once" }] },
});

function harness(retainPendingControls = true, pauseLoad = false) {
  const listeners = new Set<(event: CursorProtectedEvent) => void>();
  const emit = (event: CursorProtectedEvent) => { for (const listener of listeners) listener(event); };
  let release!: () => void;
  const loaded = new Promise<void>(resolve => { release = resolve; });
  let available = true;
  const respond = vi.fn(() => true);
  const client: CursorAcpClient = {
    isAvailable: () => available,
    initialize: async () => capabilities, authenticate: async () => "authenticated", listSessions: async () => ({ sessions: [] }),
    newSession: async () => ({ sessionId }),
    loadSession: vi.fn(async () => {
      emit({ v: 1, kind: "session_ready", sessionId, capabilities });
      for (const kind of ["permission", "question", "plan"] as const) emit(control(`restored-${kind}`, kind));
      if (pauseLoad) await loaded;
    }),
    resumeSession: async () => {}, closeSession: async () => {},
    prompt: async () => ({ stopReason: "end_turn" }), cancel: vi.fn(), respond,
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); }, stop: vi.fn(async () => {}),
  };
  const frames: TranslatedFrame[] = [];
  const adapter = createCursorAdapter({ client, cwd: "/synthetic/project", sessionId, preferLoad: true, retainPendingControls });
  adapter.setEventSink(frame => frames.push(frame));
  const controls = () => frames.filter(frame => frame.type === "event" && frame.kind === "cursor_update" && ["permission", "question", "plan"].includes(String((frame.payload as CursorProtectedEvent).kind)));
  return { adapter, client, emit, respond, controls, release, unavailable: () => { available = false; } };
}

describe("self-hosted current-process Cursor controls", () => {
  it("suppresses restored controls until setup fully completes, despite early session_ready", async () => {
    const h = harness(true, true);
    const loading = h.adapter.ready();
    await vi.waitFor(() => expect(h.client.loadSession).toHaveBeenCalledOnce());
    h.emit(control("during-load"));
    expect(h.adapter.pendingControls()).toEqual([]);
    expect(h.controls()).toEqual([]);
    expect(h.respond).not.toHaveBeenCalled();
    h.release(); await loading;
    for (const kind of ["permission", "question", "plan"] as const) h.emit(control(`live-${kind}`, kind));
    expect(h.adapter.pendingControls().map(event => event.kind)).toEqual(["permission", "question", "plan"]);
    expect(h.controls()).toHaveLength(3);
    await h.adapter.stop("synthetic cleanup");
  });

  it("returns detached snapshots, excludes another session, and retains no history in a new adapter", async () => {
    const h = harness(); await h.adapter.ready();
    const event = control("live"); h.emit(event);
    (event.payload as { title: string }).title = "mutated native object";
    const snapshot = h.adapter.pendingControls();
    (snapshot[0] as Extract<CursorProtectedEvent, { kind: "permission" | "question" | "plan" }>).payload = "mutated snapshot";
    expect(h.adapter.pendingControls()[0]).toEqual(control("live"));
    h.emit({ ...control("foreign"), sessionId: "another-session" });
    expect(h.adapter.pendingControls()).toHaveLength(1);
    const restarted = harness(); await restarted.adapter.ready();
    expect(restarted.adapter.pendingControls()).toEqual([]);
    await h.adapter.stop("synthetic cleanup"); await restarted.adapter.stop("synthetic cleanup");
  });

  it.each(["completed", "failedBeforeHandoff", "unknown"] as const)("removes stale controls after native delivery %s", async state => {
    const h = harness(); await h.adapter.ready(); h.emit(control("live"));
    h.emit({ v: 1, kind: "delivery", sessionId, intentId: "synthetic-turn", state });
    expect(h.adapter.pendingControls()).toEqual([]);
    expect(h.adapter.respondRequest("live", { optionId: "allow" }, "answer")).toBe(false);
    expect(h.respond).not.toHaveBeenCalled();
    await h.adapter.stop("synthetic cleanup");
  });

  it.each(["idle", "completed", "failed"] as const)("removes stale controls after native activity %s", async state => {
    const h = harness(); await h.adapter.ready(); h.emit(control("live"));
    h.emit({ v: 1, kind: "activity", sessionId, state });
    expect(h.adapter.pendingControls()).toEqual([]);
    await h.adapter.stop("synthetic cleanup");
  });

  it.each(["accepted", "refused", "threw"] as const)("removes snapshots when the native response was %s", async outcome => {
    const h = harness(); await h.adapter.ready(); h.emit(control("live"));
    if (outcome === "refused") h.respond.mockReturnValue(false);
    if (outcome === "threw") h.respond.mockImplementation(() => { throw new Error("synthetic unavailable"); });
    expect(h.adapter.respondRequest("live", { optionId: "allow" }, "answer", capabilities.revision)).toBe(outcome === "accepted");
    expect(h.adapter.pendingControls()).toEqual([]);
    expect(h.adapter.respondRequest("live", { optionId: "allow" }, "answer-again")).toBe(false);
    await h.adapter.stop("synthetic cleanup");
  });

  it("keeps a live request after invalid input and clears it when its client stops being available", async () => {
    const h = harness(); await h.adapter.ready(); h.emit(control("live"));
    expect(h.adapter.respondRequest("live", {}, "bad-answer")).toBe(false);
    expect(h.adapter.pendingControls()).toHaveLength(1);
    h.emit({ v: 1, kind: "delivery", sessionId, intentId: "another-turn", state: "failedBeforeHandoff" });
    expect(h.adapter.pendingControls()).toHaveLength(1);
    h.unavailable();
    expect(h.adapter.pendingControls()).toEqual([]);
    expect(h.adapter.respondRequest("live", { optionId: "allow" }, "late-answer")).toBe(false);
    expect(h.respond).not.toHaveBeenCalled();
    await h.adapter.stop("synthetic cleanup");
  });

  it("bounds retained requests, clears on stop, and never automatically approves overflow", async () => {
    const h = harness(); await h.adapter.ready();
    for (let index = 0; index < 257; index++) h.emit(control(`live-${index}`));
    expect(h.adapter.pendingControls()).toHaveLength(256);
    expect(h.respond).toHaveBeenCalledOnce();
    expect(h.respond).toHaveBeenCalledWith("live-256", { outcome: { outcome: "cancelled" } });
    await h.adapter.stop("synthetic cleanup");
    expect(h.adapter.pendingControls()).toEqual([]);
    expect(h.adapter.respondRequest("live-0", { optionId: "allow" }, "late-answer")).toBe(false);
  });

  it("preserves the official default replay and response behavior when retention is absent", async () => {
    const h = harness(false); await h.adapter.ready();
    expect(h.controls()).toHaveLength(3);
    expect(h.adapter.pendingControls()).toEqual([]);
    expect(h.adapter.respondRequest("restored-permission", { optionId: "allow" }, "official-answer")).toBe(true);
    await h.adapter.stop("synthetic cleanup");
  });

  // The phone builds its answer in apps/web/src/cursor.ts. Each of its answers
  // must be one this adapter accepts and turns into the native ACP outcome.
  it.each([
    ["permission", { optionId: "allow" }, { outcome: { outcome: "selected", optionId: "allow" } }],
    ["permission", { cancel: true }, { outcome: { outcome: "cancelled" } }],
    ["question", { answers: { q1: ["a1"] } }, { outcome: { outcome: "answered", answers: [{ questionId: "q1", selectedOptionIds: ["a1"] }] } }],
    ["question", { cancel: true }, { outcome: { outcome: "cancelled" } }],
    ["plan", { accepted: true }, { outcome: { outcome: "accepted" } }],
    ["plan", { accepted: false }, { outcome: { outcome: "rejected" } }],
    ["plan", { cancel: true }, { outcome: { outcome: "cancelled" } }],
  ] as const)("accepts the phone's %s answer %j", async (kind, action, native) => {
    const h = harness(); await h.adapter.ready();
    const event: CursorProtectedEvent = { ...control("live", kind), payload: kind === "question"
      ? { questions: [{ questionId: "q1", prompt: "Choose", options: [{ optionId: "a1", label: "A" }] }] }
      : { title: "Synthetic request", options: [{ optionId: "allow", name: "Allow once" }] } };
    h.emit(event);
    const phone = cursorControl({ type: "cursor_event", sessionId, capabilityRevision: capabilities.revision, kind, payload: event })!;
    expect(phone).toBeDefined();
    const answer = cursorControlResult(phone, action as CursorControlAction);
    expect(h.adapter.respondRequest("live", answer, "answer", capabilities.revision)).toBe(true);
    expect(h.respond).toHaveBeenCalledWith("live", native);
    await h.adapter.stop("synthetic cleanup");
  });
});
