import { describe, it, expect } from "vitest";
import { createHub, type ShellConn } from "../src/hub.js";
import type { HubFrame } from "../src/hub-protocol.js";

// A shell stub that records what the hub sends into it.
function makeShell(): ShellConn & { sent: HubFrame[] } {
  const sent: HubFrame[] = [];
  let frameCb: ((f: HubFrame) => void) | null = null;
  let closeCb: (() => void) | null = null;
  return {
    sent,
    send: (f) => sent.push(f),
    onFrame: (cb) => {
      frameCb = cb;
    },
    onClose: (cb) => {
      closeCb = cb;
    },
    // test helpers
    __emit: (f: HubFrame) => frameCb?.(f),
    __close: () => closeCb?.(),
  } as ShellConn & { sent: HubFrame[] };
}

function registerTerm(shell: ShellConn, termId: string, sessionId?: string) {
  // Drive the shell's registration frame through the onFrame handler.
  (shell as unknown as { __emit: (f: HubFrame) => void }).__emit({
    t: "reg",
    termId,
    cwd: "/c",
    title: "claude",
    cols: 80,
    rows: 24,
    ...(sessionId ? { sessionId } : {}),
  } as HubFrame);
}

describe("hub CC send-receipt", () => {
  it("waits for the shell PTY acknowledgement before emitting send_receipt", () => {
    const cloud: Record<string, unknown>[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const shell = makeShell();
    hub.addShell(shell);
    registerTerm(shell, "t1", "sess-1");

    hub.handleCloud({
      type: "cc_term_input",
      termId: "t1",
      data: "hello",
      requestId: "req-1",
      sessionId: "sess-1",
    });

    expect(shell.sent).toContainEqual({
      t: "in",
      termId: "t1",
      data: "hello",
      requestId: "req-1",
      sessionId: "sess-1",
    });
    expect(cloud.filter((m) => m.kind === "send_receipt")).toHaveLength(0);

    (shell as unknown as { __emit: (f: HubFrame) => void }).__emit({
      t: "input_ack",
      termId: "t1",
      requestId: "req-1",
      sessionId: "sess-1",
      ok: true,
    } as HubFrame);

    const receipts = cloud.filter((m) => m.kind === "send_receipt");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      type: "cc_event",
      kind: "send_receipt",
      sessionId: "sess-1",
      payload: { requestId: "req-1", ok: true },
    });
  });

  it("ignores an acknowledgement from a terminal that did not get the message", () => {
    const cloud: Record<string, unknown>[] = [];
    const confirmed: string[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m), onInputConfirmed: (i) => confirmed.push(i.requestId) });
    const [target, other] = [makeShell(), makeShell()];
    hub.addShell(target); hub.addShell(other);
    registerTerm(target, "t1", "sess-1"); registerTerm(other, "t2", "sess-2");
    hub.handleCloud({ type: "cc_term_input", termId: "t1", data: "hello", requestId: "req-1", sessionId: "sess-1" });
    const ack = (shell: ShellConn, termId: string, sessionId: string) =>
      (shell as unknown as { __emit: (f: HubFrame) => void }).__emit(
        { t: "input_ack", termId, requestId: "req-1", sessionId, ok: true } as HubFrame);

    ack(other, "t1", "sess-1"); // another program names this terminal
    ack(other, "t2", "sess-2"); // its own terminal never got the message
    ack(target, "t1", "sess-2"); // the right terminal, for another conversation
    expect(cloud.filter((m) => m.kind === "send_receipt")).toHaveLength(0);
    expect(confirmed).toEqual([]);

    ack(target, "t1", "sess-1");
    expect(cloud.filter((m) => m.kind === "send_receipt")).toHaveLength(1);
    expect(confirmed).toEqual(["req-1"]);
  });

  it("stays legacy fire-and-forget (no receipt) when no requestId is present", () => {
    const cloud: Record<string, unknown>[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const shell = makeShell();
    hub.addShell(shell);
    registerTerm(shell, "t1", "sess-1");

    hub.handleCloud({ type: "cc_term_input", termId: "t1", data: "hello" });

    expect(cloud.filter((m) => m.kind === "send_receipt")).toHaveLength(0);
  });

  it("falls back to the term's own sessionId when cloud omits it", () => {
    const cloud: Record<string, unknown>[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const shell = makeShell();
    hub.addShell(shell);
    registerTerm(shell, "t1", "sess-local");

    hub.handleCloud({
      type: "cc_term_input",
      termId: "t1",
      data: "hi",
      requestId: "req-2",
    });

    expect(shell.sent).toContainEqual({
      t: "in",
      termId: "t1",
      data: "hi",
      requestId: "req-2",
      sessionId: "sess-local",
    });
    (shell as unknown as { __emit: (f: HubFrame) => void }).__emit({
      t: "input_ack",
      termId: "t1",
      requestId: "req-2",
      sessionId: "sess-local",
      ok: true,
    } as HubFrame);

    const receipts = cloud.filter((m) => m.kind === "send_receipt");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      sessionId: "sess-local",
      payload: { requestId: "req-2", ok: true },
    });
  });

  it("forwards a failed PTY acknowledgement as a negative receipt", () => {
    const cloud: Record<string, unknown>[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const shell = makeShell();
    hub.addShell(shell);
    registerTerm(shell, "t1", "sess-1");

    hub.handleCloud({
      type: "cc_term_input",
      termId: "t1",
      data: "hello",
      requestId: "req-fail",
      sessionId: "sess-1",
    });
    (shell as unknown as { __emit: (f: HubFrame) => void }).__emit({
      t: "input_ack",
      termId: "t1",
      requestId: "req-fail",
      sessionId: "sess-1",
      ok: false,
      error: "pty_write_failed",
    } as HubFrame);

    expect(cloud.filter((m) => m.kind === "send_receipt")).toEqual([
      expect.objectContaining({
        sessionId: "sess-1",
        payload: {
          requestId: "req-fail",
          ok: false,
          error: "pty_write_failed",
        },
      }),
    ]);
  });

  it("re-acks a duplicate requestId without re-injecting into the pty", () => {
    const cloud: Record<string, unknown>[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const shell = makeShell();
    hub.addShell(shell);
    registerTerm(shell, "t1", "sess-1");

    const input = {
      type: "cc_term_input",
      termId: "t1",
      data: "hello",
      requestId: "req-dup",
      sessionId: "sess-1",
    };
    hub.handleCloud(input);
    // Cloud/phone retry after a lost receipt: same requestId again.
    hub.handleCloud(input);

    // Only ONE injection reached the pty — retries are idempotent.
    expect(shell.sent.filter((f) => f.t === "in")).toHaveLength(1);
    // The duplicate was answered with a synthesized positive receipt so the
    // waiting cloud route resolves instead of timing out.
    expect(cloud.filter((m) => m.kind === "send_receipt")).toEqual([
      expect.objectContaining({
        type: "cc_event",
        sessionId: "sess-1",
        payload: { requestId: "req-dup", ok: true, duplicate: true },
      }),
    ]);
  });

  it("self-heals a ghost termId: negative receipt + cc_term_bye", () => {
    const cloud: Record<string, unknown>[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    // No shell registered at all — the cloud believes a term exists (optimistic
    // registration survived a zombie socket) but the hub knows nothing.
    hub.handleCloud({
      type: "cc_term_input",
      termId: "ghost-1",
      data: "hello",
      requestId: "req-ghost",
      sessionId: "sess-1",
    });

    expect(cloud).toContainEqual(
      expect.objectContaining({
        type: "cc_event",
        kind: "send_receipt",
        sessionId: "sess-1",
        payload: { requestId: "req-ghost", ok: false, error: "term_not_found", safeToRetry: true },
      }),
    );
    expect(cloud).toContainEqual({ type: "cc_term_bye", termId: "ghost-1" });
  });

  it("drops a ghost-term legacy input (no requestId) with only cc_term_bye", () => {
    const cloud: Record<string, unknown>[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    hub.handleCloud({ type: "cc_term_input", termId: "ghost-2", data: "x" });

    expect(cloud.filter((m) => m.kind === "send_receipt")).toHaveLength(0);
    expect(cloud).toContainEqual({ type: "cc_term_bye", termId: "ghost-2" });
  });

  it("reports the original input data via onInputConfirmed on a positive ack", () => {
    const confirmed: {
      termId: string;
      sessionId: string;
      requestId: string;
      data: string;
    }[] = [];
    const hub = createHub({
      onCloudSend: () => {},
      onInputConfirmed: (info) => confirmed.push(info),
    });
    const shell = makeShell();
    hub.addShell(shell);
    registerTerm(shell, "t1", "sess-1");

    hub.handleCloud({
      type: "cc_term_input",
      termId: "t1",
      data: "land me in the jsonl\r",
      requestId: "req-1",
      sessionId: "sess-1",
    });
    // No ack yet → nothing confirmed (bytes not proven in the pty).
    expect(confirmed).toHaveLength(0);

    (shell as unknown as { __emit: (f: HubFrame) => void }).__emit({
      t: "input_ack",
      termId: "t1",
      requestId: "req-1",
      sessionId: "sess-1",
      ok: true,
    } as HubFrame);
    expect(confirmed).toEqual([
      {
        termId: "t1",
        sessionId: "sess-1",
        requestId: "req-1",
        data: "land me in the jsonl\r",
      },
    ]);
  });

  it("does not call onInputConfirmed on a failed ack", () => {
    const confirmed: unknown[] = [];
    const hub = createHub({
      onCloudSend: () => {},
      onInputConfirmed: (info) => confirmed.push(info),
    });
    const shell = makeShell();
    hub.addShell(shell);
    registerTerm(shell, "t1", "sess-1");

    hub.handleCloud({
      type: "cc_term_input",
      termId: "t1",
      data: "x",
      requestId: "req-1",
      sessionId: "sess-1",
    });
    (shell as unknown as { __emit: (f: HubFrame) => void }).__emit({
      t: "input_ack",
      termId: "t1",
      requestId: "req-1",
      sessionId: "sess-1",
      ok: false,
      error: "pty_write_failed",
    } as HubFrame);
    expect(confirmed).toHaveLength(0);
  });

  it("types a cc_send-routed input once; the same requestId via term/input is a duplicate", async () => {
    const cloud: Record<string, unknown>[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const shell = makeShell();
    hub.addShell(shell);
    registerTerm(shell, "phone-1", "sess-1");

    const viaSend = hub.inputAndAwaitReceipt({
      termId: "phone-1",
      sessionId: "sess-1",
      data: "hi\r",
      requestId: "macsend-1",
    });
    (shell as unknown as { __emit: (f: HubFrame) => void }).__emit({
      t: "input_ack",
      termId: "phone-1",
      requestId: "macsend-1",
      sessionId: "sess-1",
      ok: true,
    } as HubFrame);
    await expect(viaSend).resolves.toEqual({ ok: true });

    // A phone retry of the same request over /cc/term/input.
    hub.handleCloud({
      type: "cc_term_input",
      termId: "phone-1",
      sessionId: "sess-1",
      data: "hi\r",
      requestId: "macsend-1",
    });
    expect(shell.sent.filter((f) => f.t === "in")).toHaveLength(1);
    const receipts = cloud.filter((m) => m.kind === "send_receipt");
    expect(receipts.map((m) => m.payload)).toEqual([
      { requestId: "macsend-1", ok: true },
      { requestId: "macsend-1", ok: true, duplicate: true },
    ]);
  });

  it("resolves a pending input as undefined when its pty closes before the ack", async () => {
    const hub = createHub({ onCloudSend: () => {} });
    const shell = makeShell();
    hub.addShell(shell);
    registerTerm(shell, "phone-2", "sess-2");
    const pending = hub.inputAndAwaitReceipt({
      termId: "phone-2",
      sessionId: "sess-2",
      data: "x\r",
      requestId: "r-close",
    });
    (shell as unknown as { __close: () => void }).__close();
    await expect(pending).resolves.toBeUndefined();
  });

  it("resolves with term_not_found for a term the hub does not own", async () => {
    const hub = createHub({ onCloudSend: () => {} });
    await expect(
      hub.inputAndAwaitReceipt({ termId: "ghost", sessionId: "s", data: "x\r", requestId: "r-ghost" }),
    ).resolves.toEqual({ ok: false, error: "term_not_found" });
  });
});
