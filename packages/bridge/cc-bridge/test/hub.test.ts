import { describe, it, expect, vi } from "vitest";
import { createHub, createSessionNetworkResync, type ShellConn } from "../src/hub.js";
import type { HubFrame } from "../src/hub-protocol.js";

function fakeShell() {
  let frameCb: (f: HubFrame) => void = () => {};
  let closeCb: () => void = () => {};
  const sent: HubFrame[] = [];
  const conn: ShellConn = {
    send: (f) => sent.push(f),
    onFrame: (cb) => {
      frameCb = cb;
    },
    onClose: (cb) => {
      closeCb = cb;
    },
  };
  return {
    conn,
    sent, // hub → this shell
    emit: (f: HubFrame) => frameCb(f),
    close: () => closeCb(),
  };
}

describe("hub", () => {
  it("registers two shells → two cc_term_hello, tracks both", () => {
    const cloud: any[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const a = fakeShell();
    const b = fakeShell();
    hub.addShell(a.conn);
    hub.addShell(b.conn);
    a.emit({
      t: "reg",
      termId: "A",
      cwd: "/a",
      title: "claude",
      cols: 80,
      rows: 24,
    });
    b.emit({
      t: "reg",
      termId: "B",
      cwd: "/b",
      title: "claude",
      cols: 80,
      rows: 24,
    });
    const hellos = cloud
      .filter((m) => m.type === "cc_term_hello")
      .map((m) => m.termId);
    expect(hellos).toEqual(["A", "B"]);
    expect(hub.activeTermIds().sort()).toEqual(["A", "B"]);
  });

  it("forwards shell output to the cloud as cc_term_output", () => {
    const cloud: any[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const a = fakeShell();
    hub.addShell(a.conn);
    a.emit({
      t: "reg",
      termId: "A",
      cwd: "/a",
      title: "c",
      cols: 80,
      rows: 24,
    });
    a.emit({ t: "out", termId: "A", data: "QkJC" });
    const out = cloud.find((m) => m.type === "cc_term_output");
    expect(out).toMatchObject({ termId: "A", data: "QkJC" });
  });

  it("routes cloud input to the RIGHT shell by termId", () => {
    const hub = createHub({ onCloudSend: () => {} });
    const a = fakeShell();
    const b = fakeShell();
    hub.addShell(a.conn);
    hub.addShell(b.conn);
    a.emit({
      t: "reg",
      termId: "A",
      cwd: "/a",
      title: "c",
      cols: 80,
      rows: 24,
    });
    b.emit({
      t: "reg",
      termId: "B",
      cwd: "/b",
      title: "c",
      cols: 80,
      rows: 24,
    });
    hub.handleCloud({ type: "cc_term_input", termId: "B", data: "ls\r" });
    expect(a.sent).toHaveLength(0);
    expect(b.sent).toEqual([{ t: "in", termId: "B", data: "ls\r" }]);
  });

  it("routes cc_term_refresh to the right shell (force repaint)", () => {
    const hub = createHub({ onCloudSend: () => {} });
    const a = fakeShell();
    hub.addShell(a.conn);
    a.emit({
      t: "reg",
      termId: "A",
      cwd: "/a",
      title: "c",
      cols: 80,
      rows: 24,
    });
    hub.handleCloud({ type: "cc_term_refresh", termId: "A" });
    expect(a.sent).toEqual([{ t: "refresh", termId: "A" }]);
  });

  it("routes resize too", () => {
    const hub = createHub({ onCloudSend: () => {} });
    const a = fakeShell();
    hub.addShell(a.conn);
    a.emit({
      t: "reg",
      termId: "A",
      cwd: "/a",
      title: "c",
      cols: 80,
      rows: 24,
    });
    hub.handleCloud({
      type: "cc_term_resize",
      termId: "A",
      cols: 100,
      rows: 30,
    });
    expect(a.sent).toEqual([{ t: "resize", termId: "A", cols: 100, rows: 30 }]);
  });

  it("shell disconnect → cc_term_bye + dropped", () => {
    const cloud: any[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const a = fakeShell();
    hub.addShell(a.conn);
    a.emit({
      t: "reg",
      termId: "A",
      cwd: "/a",
      title: "c",
      cols: 80,
      rows: 24,
    });
    a.close();
    expect(cloud.find((m) => m.type === "cc_term_bye")).toMatchObject({
      termId: "A",
    });
    expect(hub.activeTermIds()).toEqual([]);
  });

  it("explicit bye frame also drops the term", () => {
    const cloud: any[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const a = fakeShell();
    hub.addShell(a.conn);
    a.emit({
      t: "reg",
      termId: "A",
      cwd: "/a",
      title: "c",
      cols: 80,
      rows: 24,
    });
    a.emit({ t: "bye", termId: "A" });
    expect(hub.activeTermIds()).toEqual([]);
  });

  it("cloud input for an unknown term does not throw", () => {
    const hub = createHub({ onCloudSend: () => {} });
    expect(() =>
      hub.handleCloud({ type: "cc_term_input", termId: "ghost", data: "x" }),
    ).not.toThrow();
  });

  it("forwards the claude sessionId in cc_term_hello (so the phone can map it)", () => {
    const cloud: any[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const a = fakeShell();
    hub.addShell(a.conn);
    a.emit({
      t: "reg",
      termId: "A",
      cwd: "/a",
      title: "claude",
      cols: 80,
      rows: 24,
      sessionId: "sess-xyz",
    });
    const hello = cloud.find((m) => m.type === "cc_term_hello");
    expect(hello).toMatchObject({ termId: "A", sessionId: "sess-xyz" });
  });

  it("emits managed-term metadata on register and removal without changing cloud frames", () => {
    const cloud: any[] = [];
    const changes: Array<Array<{ termId: string; sessionId?: string }>> = [];
    const hub = createHub({
      onCloudSend: (m) => cloud.push(m),
      onTermsChanged: (terms) => changes.push(terms),
    });
    const a = fakeShell();
    hub.addShell(a.conn);
    a.emit({
      t: "reg",
      termId: "A",
      cwd: "/a",
      title: "claude",
      cols: 80,
      rows: 24,
      sessionId: "sess-xyz",
    });
    expect(changes.at(-1)).toEqual([{ termId: "A", sessionId: "sess-xyz" }]);
    a.emit({ t: "bye", termId: "A" });
    expect(changes.at(-1)).toEqual([]);
    expect(cloud).toEqual([
      expect.objectContaining({ type: "cc_term_hello", termId: "A" }),
      expect.objectContaining({ type: "cc_term_bye", termId: "A" }),
    ]);
  });

  it("resyncToCloud re-announces every active term (post-reconnect)", () => {
    const cloud: any[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const a = fakeShell();
    const b = fakeShell();
    hub.addShell(a.conn);
    hub.addShell(b.conn);
    a.emit({
      t: "reg",
      termId: "A",
      cwd: "/a",
      title: "claude",
      cols: 80,
      rows: 24,
    });
    b.emit({
      t: "reg",
      termId: "B",
      cwd: "/b",
      title: "claude",
      cols: 90,
      rows: 30,
    });
    cloud.length = 0; // simulate a reconnect: forget what was already sent
    hub.resyncToCloud();
    const hellos = cloud.filter((m) => m.type === "cc_term_hello");
    expect(hellos.map((m) => m.termId).sort()).toEqual(["A", "B"]);
    expect(hellos.find((m) => m.termId === "B")).toMatchObject({
      cols: 90,
      rows: 30,
    });
  });
});

describe("sendTitleForSession", () => {
  const reg = (termId: string, sessionId?: string): HubFrame => ({
    t: "reg",
    termId,
    cwd: `/${termId}`,
    title: "claude",
    cols: 80,
    rows: 24,
    ...(sessionId ? { sessionId } : {}),
  });

  it("routes a title frame to every shell registered for the session", () => {
    const hub = createHub({ onCloudSend: () => {} });
    const a = fakeShell();
    const b = fakeShell();
    const c = fakeShell();
    hub.addShell(a.conn);
    hub.addShell(b.conn);
    hub.addShell(c.conn);
    a.emit(reg("A", "s-1"));
    b.emit(reg("B", "s-1"));
    c.emit(reg("C", "s-2"));
    expect(hub.sendTitleForSession("s-1", "测试甲")).toBe(2);
    expect(a.sent).toEqual([{ t: "title", termId: "A", title: "测试甲" }]);
    expect(b.sent).toEqual([{ t: "title", termId: "B", title: "测试甲" }]);
    expect(c.sent).toEqual([]);
  });

  it("unknown session is a no-op returning 0 (no self-heal bye)", () => {
    const cloud: unknown[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    expect(hub.sendTitleForSession("ghost", "x")).toBe(0);
    expect(cloud).toEqual([]);
  });

  it("replays a pending title when a shell (re-)registers for the session", () => {
    const hub = createHub({
      onCloudSend: () => {},
      pendingTitleFor: (sessionId) =>
        sessionId === "s-1" ? "测试甲" : undefined,
    });
    const a = fakeShell();
    const b = fakeShell();
    hub.addShell(a.conn);
    hub.addShell(b.conn);
    a.emit(reg("A", "s-1"));
    b.emit(reg("B", "s-2"));
    expect(a.sent).toEqual([{ t: "title", termId: "A", title: "测试甲" }]);
    expect(b.sent).toEqual([]);
  });

  it("learns the session from the first phone input (fresh claude has no sessionId at reg) and applies a pending title", () => {
    const cloud: any[] = [];
    const hub = createHub({
      onCloudSend: (m) => cloud.push(m),
      pendingTitleFor: (sessionId) =>
        sessionId === "s-1" ? "测试甲" : undefined,
    });
    const a = fakeShell();
    hub.addShell(a.conn);
    a.emit(reg("A")); // fresh `claude` — no sessionId yet
    expect(a.sent).toEqual([]);
    hub.handleCloud({
      type: "cc_term_input",
      termId: "A",
      sessionId: "s-1",
      data: "hi",
    });
    // Title frame first, then the input itself.
    expect(a.sent[0]).toEqual({ t: "title", termId: "A", title: "测试甲" });
    expect(a.sent[1]).toMatchObject({ t: "in", termId: "A" });
    // The learned binding is used for later renames and cloud re-announces.
    expect(hub.sendTitleForSession("s-1", "测试乙")).toBe(1);
    hub.resyncToCloud();
    const hellos = cloud.filter((m: any) => m.type === "cc_term_hello");
    expect(hellos.at(-1).sessionId).toBe("s-1");
  });
});

describe("session network resync", () => {
  it("155 binding ACKs resync each matching term once and coalesce the catalog", () => {
    vi.useFakeTimers();
    try {
      const cloud: Record<string, unknown>[] = [];
      const hub = createHub({ onCloudSend: frame => cloud.push(frame) });
      for (let index = 0; index < 155; index++) {
        const shell = fakeShell();
        hub.addShell(shell.conn);
        shell.emit({ t: "reg", termId: `term-${index}`, sessionId: `session-${index}`,
          cwd: "/fixture", title: "Claude", cols: 80, rows: 24 });
      }
      cloud.length = 0;
      const publishSnapshot = vi.fn();
      const resync = createSessionNetworkResync({
        isCurrent: () => true,
        resyncSession: sessionId => hub.resyncToCloud(sessionId),
        publishSnapshot,
      });
      for (let index = 0; index < 155; index++) {
        resync.ready(`session-${index}`);
        vi.advanceTimersByTime(10); // Binding ACKs need not land in one tick.
      }
      expect(cloud).toHaveLength(155);
      expect(new Set(cloud.map(frame => frame.termId)).size).toBe(155);
      expect(publishSnapshot).not.toHaveBeenCalled();
      vi.advanceTimersByTime(250);
      expect(publishSnapshot).toHaveBeenCalledTimes(1);
      cloud.length = 0;
      resync.ready("session-0");
      expect(cloud.map(frame => frame.termId)).toEqual(["term-0"]);
      vi.advanceTimersByTime(250);
      expect(publishSnapshot).toHaveBeenCalledTimes(2);
      cloud.length = 0;
      hub.resyncToCloud();
      expect(cloud).toHaveLength(155); // Initial reconnect still announces all.
      resync.stop();
    } finally { vi.useRealTimers(); }
  });

  it("guards queued snapshots against gate closure, stale generations and shutdown", () => {
    vi.useFakeTimers();
    try {
      let current = true;
      const resyncSession = vi.fn();
      const publishSnapshot = vi.fn();
      const resync = createSessionNetworkResync({ isCurrent: () => current, resyncSession, publishSnapshot });
      resync.ready(undefined);
      resync.ready("");
      expect(resyncSession).not.toHaveBeenCalled();
      resync.ready("A");
      current = false;
      vi.advanceTimersByTime(250);
      resync.ready("B");
      expect(resyncSession).toHaveBeenCalledTimes(1);
      expect(publishSnapshot).not.toHaveBeenCalled();
      current = true;
      resync.ready("A");
      resync.stop();
      vi.advanceTimersByTime(250);
      resync.ready("B");
      expect(resyncSession).toHaveBeenCalledTimes(2);
      expect(publishSnapshot).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
