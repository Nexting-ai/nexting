import {
  getNetworkExecutionFence,
  inheritNetworkExecutionFence,
} from "./network-execution-fence.js";
// The hub daemon's pure core: many shells (each = one wrapped `claude` pty)
// register over local IPC; the hub multiplexes them onto the single cloud
// connection and routes cloud input back to the right shell by termId.
// Socket/WS I/O is injected so this is fully unit-testable.
import type { HubFrame, RegFrame } from "./hub-protocol.js";
import { isOfficialHarnessTermId } from "./adopt-harness.js";

/** One connected shell, abstracted from the actual socket. */
export type ShellConn = {
  /** hub → shell (in / resize frames) */
  send: (frame: HubFrame) => void;
  /** register a handler for shell → hub frames */
  onFrame: (cb: (f: HubFrame) => void) => void;
  /** register a handler for the shell disconnecting */
  onClose: (cb: () => void) => void;
};

export type HubDeps = {
  /** forward a frame up to the cloud WS (cc_term_hello/output/bye) */
  onCloudSend: (msg: Record<string, unknown>) => void;
  /** A receipt-bearing input was accepted by the pty (input_ack ok). The
   * receipt only proves the bytes landed — the delivery confirmer uses this
   * to start watching the session jsonl for the user entry that proves
   * claude actually took the message. */
  onInputConfirmed?: (info: {
    termId: string;
    sessionId: string;
    requestId: string;
    data: string;
  }) => void;
  /** Snapshot of the live, locally managed terminal registry. This is a
   * local health seam only; it is never serialized into a cloud frame. */
  onTermsChanged?: (
    terms: Array<{ termId: string; sessionId?: string }>,
  ) => void;
  /** Manual tab-title override known for a session, consulted when a shell
   * (re-)registers so a rename survives daemon restarts and shell reconnects.
   * Local-only; never serialized into a cloud frame. */
  pendingTitleFor?: (sessionId: string) => string | undefined;
};

export type Hub = {
  addShell: (conn: ShellConn) => void;
  handleCloud: (msg: Record<string, unknown>) => void;
  activeTermIds: () => string[];
  /** Push a manual tab-title override to every shell whose reg frame named
   * this sessionId. Zero matches is a no-op returning 0 — a stale title
   * proves nothing about cloud state, so unlike input it triggers no
   * self-heal. */
  sendTitleForSession: (sessionId: string, title: string) => number;
  /** Re-announce all terms on initial reconnect, or only one session's terms
   * when that session's network binding becomes ready. */
  resyncToCloud: (sessionId?: string) => void;
  /** Nexting-owned ptys (shim or phone-started) currently hosting this
   * session. Adopted official harness terms are excluded: writing to their
   * slave tty is screen output, never TUI input. */
  ptyTermIdsForSession: (sessionId: string) => string[];
  /** The claude session id a registered term reported in its reg frame. */
  sessionIdForTerm: (termId: string) => string | undefined;
  /** Nexting-owned ptys with their mapped session and child pid (local only). */
  ptyTerms: () => Array<{ termId: string; sessionId?: string; pid?: number }>;
  /** The pty's child now runs another session (in-TUI /resume, /clear):
   * move the mapping, re-announce the term, and stop phone input from
   * re-learning the stale id. No-op when unchanged or unknown term. */
  rebindTermSession: (termId: string, sessionId: string) => boolean;
  /** `cc_term_input` into one hub pty, resolving with the receipt the hub
   * emitted for that requestId (input_ack, duplicate re-ack or
   * term_not_found). Resolves undefined when the term closed first or the
   * input carried no requestId. Same dedup, readiness gate and receipt as a
   * phone `/cc/term/input`; only the completion is observable. */
  inputAndAwaitReceipt: (
    msg: Record<string, unknown>,
  ) => Promise<PtyInputReceipt | undefined>;
  /** Write one raw key sequence (e.g. Esc) into these ptys, inheriting the
   * caller's network execution fence. */
  writeKey: (
    termIds: string[],
    data: string,
    fenceSource?: Record<string, unknown>,
  ) => void;
};

export type PtyInputReceipt = {
  ok: boolean;
  error?: string;
  duplicate?: boolean;
};

/** Cloud-facing hello: never carries the local-only pid. */
function helloFrame(meta: RegFrame): Record<string, unknown> {
  return {
    type: "cc_term_hello",
    termId: meta.termId,
    cwd: meta.cwd,
    title: meta.title,
    cols: meta.cols,
    rows: meta.rows,
    sessionId: meta.sessionId,
  };
}

export function createHub(deps: HubDeps): Hub {
  /** requestId → callers awaiting that input's send_receipt. */
  const receiptWaiters = new Map<
    string,
    Array<{ termId: string; resolve: (r: PtyInputReceipt | undefined) => void }>
  >();
  const settleReceipt = (
    requestId: string,
    receipt: PtyInputReceipt | undefined,
    termId?: string,
  ) => {
    const waiting = receiptWaiters.get(requestId);
    if (!waiting) return;
    const keep = waiting.filter((w) => termId !== undefined && w.termId !== termId);
    for (const w of waiting) if (!keep.includes(w)) w.resolve(receipt);
    if (keep.length) receiptWaiters.set(requestId, keep);
    else receiptWaiters.delete(requestId);
  };
  const cloudSend = (termId: string, msg: Record<string, unknown>) => {
    deps.onCloudSend(msg);
    if (msg.type !== "cc_event" || msg.kind !== "send_receipt") return;
    const payload = msg.payload as Record<string, unknown> | undefined;
    const requestId = typeof payload?.requestId === "string" ? payload.requestId : "";
    if (!requestId) return;
    settleReceipt(requestId, {
      ok: payload?.ok === true,
      ...(typeof payload?.error === "string" ? { error: payload.error } : {}),
      ...(payload?.duplicate === true ? { duplicate: true } : {}),
    }, termId);
  };
  const terms = new Map<
    string,
    {
      meta: RegFrame;
      shell: ShellConn;
      /** requestIds already injected into this pty (FIFO-capped). A cloud/phone
       * retry whose receipt got lost in a reconnect must be RE-ACKED, never
       * re-typed — otherwise a receipt-wait + retry loop types the same message
       * into claude several times (the 2026-07 outbox retry storm). */
      seenRequestIds: Set<string>;
      seenOrder: string[];
      fencedOutcomes: Map<string, { ok: boolean; error?: string } | undefined>;
      /** sessionId was read from the child's own sessions record. */
      sessionVerified?: boolean;
    }
  >();
  const SEEN_CAP = 200;
  /** (termId, requestId) → the input we forwarded, held until its input_ack arrives so
   * onInputConfirmed can hand the ORIGINAL data (the jsonl needle) to the
   * delivery confirmer. Same FIFO cap as seenRequestIds. */
  const inputKey = (termId: string, requestId: string) => JSON.stringify([termId, requestId]);
  const pendingInputs = new Map<
    string,
    { termId: string; sessionId: string; data: string }
  >();
  const trackPending = (
    requestId: string,
    v: { termId: string; sessionId: string; data: string },
  ) => {
    pendingInputs.set(inputKey(v.termId, requestId), v);
    if (pendingInputs.size > SEEN_CAP)
      pendingInputs.delete(pendingInputs.keys().next().value!);
  };

  function notifyTermsChanged() {
    deps.onTermsChanged?.(
      [...terms.values()]
        .map(({ meta }) => ({
          termId: meta.termId,
          ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
        }))
        .sort((a, b) => a.termId.localeCompare(b.termId)),
    );
  }

  function removeTerm(termId: string) {
    for (const requestId of [...receiptWaiters.keys()])
      settleReceipt(requestId, undefined, termId);
    if (terms.delete(termId)) {
      deps.onCloudSend({ type: "cc_term_bye", termId });
      notifyTermsChanged();
    }
  }

  function addShell(conn: ShellConn) {
    let myTermId: string | null = null;
    conn.onFrame((f) => {
      switch (f.t) {
        case "reg":
          myTermId = f.termId;
          terms.set(f.termId, {
            meta: f,
            shell: conn,
            seenRequestIds: new Set(),
            seenOrder: [],
            fencedOutcomes: new Map(),
          });
          notifyTermsChanged();
          deps.onCloudSend(helloFrame(f));
          if (f.sessionId) {
            const pendingTitle = deps.pendingTitleFor?.(f.sessionId);
            if (pendingTitle) {
              conn.send({ t: "title", termId: f.termId, title: pendingTitle });
            }
          }
          break;
        case "out":
          deps.onCloudSend({
            type: "cc_term_output",
            termId: f.termId,
            data: f.data,
          });
          break;
        case "bye":
          removeTerm(f.termId);
          break;
        case "input_ack": {
          if (myTermId !== f.termId) break;
          const entry = terms.get(f.termId);
          const key = inputKey(f.termId, f.requestId);
          const pending = pendingInputs.get(key);
          if (entry?.shell !== conn || !pending || pending.sessionId !== f.sessionId) break;
          const outcome = {
            ok: f.ok,
            ...(f.error
              ? {
                  error: f.error.startsWith("network_fence_")
                    ? f.error
                    : "pty_write_failed",
                }
              : {}),
          };
          if (entry?.fencedOutcomes.has(f.requestId)) {
            entry.fencedOutcomes.set(f.requestId, outcome);
          }
          cloudSend(f.termId, {
            type: "cc_event",
            kind: "send_receipt",
            sessionId: f.sessionId,
            payload: {
              requestId: f.requestId,
              ...outcome,
            },
          });
          pendingInputs.delete(key);
          if (f.ok) deps.onInputConfirmed?.({ ...pending, requestId: f.requestId });
          break;
        }
        // in / resize are hub→shell only; ignore if a shell sends them
      }
    });
    conn.onClose(() => {
      if (myTermId) removeTerm(myTermId);
    });
  }

  function handleCloud(msg: Record<string, unknown>) {
    const termId = msg.termId as string | undefined;
    if (!termId) return;
    const entry = terms.get(termId);
    if (!entry) {
      // Ghost termId: the cloud believes this term is live (e.g. an optimistic
      // registration that outlived a zombie socket / hub restart) but no shell
      // here owns it. Self-heal instead of silently dropping (the old black
      // hole): tell the cloud the term is gone so it falls off /term/list, and
      // answer a receipt-bearing input with an explicit failure so the phone
      // shows an honest "not delivered" and respawns a fresh pty.
      const requestId = msg.requestId as string | undefined;
      const sessionId = msg.sessionId as string | undefined;
      if (msg.type === "cc_term_input" && requestId && sessionId) {
        cloudSend(termId, {
          type: "cc_event",
          kind: "send_receipt",
          sessionId,
          payload: { requestId, ok: false, error: "term_not_found", safeToRetry: true },
        });
      }
      deps.onCloudSend({ type: "cc_term_bye", termId });
      return;
    }
    if (msg.type === "cc_term_input") {
      const requestId = msg.requestId as string | undefined;
      const receiptSession =
        (msg.sessionId as string | undefined) ?? entry.meta.sessionId;
      if (
        msg.sessionId &&
        entry.meta.sessionId !== msg.sessionId &&
        // A verified switch is the child's own record; a phone still showing
        // the old session must not drag the mapping back.
        !entry.sessionVerified
      ) {
        // Learn (or follow, after an in-CLI /resume) which session this
        // shim's claude is actually running — a fresh `claude` start has no
        // sessionId at reg time, so the phone's first input is the earliest
        // moment a pending manual title can reach this tab.
        entry.meta.sessionId = msg.sessionId as string;
        const pendingTitle = deps.pendingTitleFor?.(entry.meta.sessionId);
        if (pendingTitle) {
          entry.shell.send({ t: "title", termId, title: pendingTitle });
        }
      }
      if (requestId) {
        if (entry.seenRequestIds.has(requestId)) {
          if (entry.fencedOutcomes.has(requestId)) {
            const outcome = entry.fencedOutcomes.get(requestId);
            // Queued input is not a successful delivery. A rejected/partially
            // typed input must never turn into a positive duplicate receipt.
            if (outcome && receiptSession)
              cloudSend(termId, {
                type: "cc_event",
                kind: "send_receipt",
                sessionId: receiptSession,
                payload: { requestId, ...outcome, duplicate: true },
              });
            return;
          }
          // Retry of an input we already injected (its receipt was lost in a
          // WS/SSE reconnect). Re-ack without re-typing: retries stay
          // idempotent, so the cloud may hold for receipts and the phone may
          // retry without ever double-injecting into claude.
          // NOTE: no onInputConfirmed here — the original ack already armed
          // the delivery confirmer. If the original ack never arrived (shell
          // died between inject and ack) this dup-ack can't re-arm it (the
          // pending-input entry died with the shell); the phone's local
          // watchdog is the backstop for that narrow case.
          if (receiptSession) {
            cloudSend(termId, {
              type: "cc_event",
              kind: "send_receipt",
              sessionId: receiptSession,
              payload: { requestId, ok: true, duplicate: true },
            });
          }
          return;
        }
        if (getNetworkExecutionFence(msg))
          entry.fencedOutcomes.set(requestId, undefined);
        entry.seenRequestIds.add(requestId);
        entry.seenOrder.push(requestId);
        if (entry.seenOrder.length > SEEN_CAP) {
          const oldest = entry.seenOrder.shift()!;
          entry.seenRequestIds.delete(oldest);
          entry.fencedOutcomes.delete(oldest);
        }
      }
      if (requestId && receiptSession)
        trackPending(requestId, {
          termId,
          sessionId: receiptSession,
          data: String(msg.data ?? ""),
        });
      entry.shell.send(
        inheritNetworkExecutionFence(msg, {
          t: "in",
          termId,
          data: String(msg.data ?? ""),
          ...(getNetworkExecutionFence(msg) && receiptSession
            ? { sessionId: receiptSession }
            : {}),
          ...(requestId && receiptSession
            ? { requestId, sessionId: receiptSession }
            : {}),
        }),
      );
    } else if (msg.type === "cc_term_resize") {
      entry.shell.send({
        t: "resize",
        termId,
        cols: Number(msg.cols) || 80,
        rows: Number(msg.rows) || 24,
      });
    } else if (msg.type === "cc_term_refresh") {
      entry.shell.send({ t: "refresh", termId });
    } else if (msg.type === "cc_term_stop") {
      // Phone abandoned an eagerly-created session (or explicit stop): kill the
      // pty so it doesn't leak. The shell's mirror.stop() fires onExit → "bye"
      // → removeTerm, so the cloud/list stay consistent.
      entry.shell.send({ t: "kill", termId });
    }
  }

  function sendTitleForSession(sessionId: string, title: string): number {
    let sent = 0;
    for (const { meta, shell } of terms.values()) {
      if (meta.sessionId !== sessionId) continue;
      shell.send({ t: "title", termId: meta.termId, title });
      sent++;
    }
    return sent;
  }

  function resyncToCloud(sessionId?: string) {
    for (const { meta } of terms.values()) {
      if (sessionId !== undefined && meta.sessionId !== sessionId) continue;
      deps.onCloudSend(helloFrame(meta));
    }
  }

  function rebindTermSession(termId: string, sessionId: string): boolean {
    const entry = terms.get(termId);
    if (!entry || !sessionId || isOfficialHarnessTermId(termId)) return false;
    entry.sessionVerified = true;
    if (entry.meta.sessionId === sessionId) return false;
    entry.meta = { ...entry.meta, sessionId };
    notifyTermsChanged();
    deps.onCloudSend(helloFrame(entry.meta));
    const pendingTitle = deps.pendingTitleFor?.(sessionId);
    if (pendingTitle) entry.shell.send({ t: "title", termId, title: pendingTitle });
    return true;
  }

  function ptyTermIdsForSession(sessionId: string): string[] {
    const out: string[] = [];
    for (const { meta } of terms.values()) {
      if (meta.sessionId !== sessionId || isOfficialHarnessTermId(meta.termId))
        continue;
      out.push(meta.termId);
    }
    return out;
  }

  function inputAndAwaitReceipt(
    msg: Record<string, unknown>,
  ): Promise<PtyInputReceipt | undefined> {
    const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
    const termId = typeof msg.termId === "string" ? msg.termId : "";
    const frame = inheritNetworkExecutionFence(msg, { ...msg, type: "cc_term_input" });
    if (!requestId) {
      handleCloud(frame);
      return Promise.resolve(undefined);
    }
    const pending = new Promise<PtyInputReceipt | undefined>((resolve) => {
      const list = receiptWaiters.get(requestId) ?? [];
      list.push({ termId, resolve });
      receiptWaiters.set(requestId, list);
    });
    handleCloud(frame);
    return pending;
  }

  function writeKey(
    termIds: string[],
    data: string,
    fenceSource?: Record<string, unknown>,
  ): void {
    for (const termId of termIds) {
      const entry = terms.get(termId);
      if (!entry) continue;
      const frame: HubFrame = { t: "in", termId, data };
      entry.shell.send(
        fenceSource ? inheritNetworkExecutionFence(fenceSource, frame) : frame,
      );
    }
  }

  return {
    addShell,
    handleCloud,
    activeTermIds: () => [...terms.keys()],
    sendTitleForSession,
    resyncToCloud,
    ptyTermIdsForSession,
    inputAndAwaitReceipt,
    sessionIdForTerm: (termId: string) => terms.get(termId)?.meta.sessionId || undefined,
    ptyTerms: () =>
      [...terms.values()]
        .filter(({ meta }) => !isOfficialHarnessTermId(meta.termId))
        .map(({ meta }) => ({
          termId: meta.termId,
          ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
          ...(typeof meta.pid === "number" && meta.pid > 0 ? { pid: meta.pid } : {}),
        })),
    rebindTermSession,
    writeKey,
  };
}

/** Each binding ACK repairs only its session. Catalog state is whole-device,
 * so coalesce a burst of ready bindings into one bounded snapshot request. */
export function createSessionNetworkResync(deps: {
  isCurrent: () => boolean;
  resyncSession: (sessionId: string) => void;
  publishSnapshot: () => void;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  return {
    ready(sessionId: unknown): void {
      if (stopped || !deps.isCurrent() || typeof sessionId !== "string" || !sessionId)
        return;
      deps.resyncSession(sessionId);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        if (!stopped && deps.isCurrent()) deps.publishSnapshot();
      }, 250);
      timer.unref?.();
    },
    stop(): void {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
