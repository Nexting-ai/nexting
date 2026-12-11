/**
 * Which outgoing bridge frames mean "this turn finished" or "the Agent needs
 * approval", using the events each engine already emits. Pure: the computer
 * uses it to ask for a lock-screen notification and the phone uses it for a
 * local notification while the app is running.
 *
 * Only explicit native evidence counts, as in the production notification
 * contract: a completed outcome with the turn's identity, or a control
 * request with a stable id. Streaming text, idle markers without an outcome,
 * cancelled/failed turns and questions do not notify. A completion also needs
 * evidence that it happened while this bridge watched: the session's running
 * signal first (see PushSignalTap) or, for Claude Code, the transcript row
 * that ended the turn. Terminals replayed when a bridge starts never notify.
 */
export type PushSignalKind = "done" | "needs_approval";
export type PushSignal = { kind: PushSignalKind; sessionId: string; eventKey: string };
/** `observedLive`: the frame itself proves the completion was watched as it
 * happened, so no earlier running signal is needed. */
type Classified = (PushSignal & { observedLive?: true }) | { kind: "running"; sessionId: string };
export type TurnEvent = Classified;

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 && value.length <= 256 ? value : undefined;

export function classifyTurnEvent(frame: unknown): TurnEvent | null {
  if (!record(frame)) return null;
  const sessionId = id(frame.sessionId);
  if (!sessionId || sessionId === "__grok_control__") return null;
  const payload = record(frame.payload) ? frame.payload : {};
  const done = (turn: string | undefined): PushSignal | null => turn ? { kind: "done", sessionId, eventKey: `done:${sessionId}:${turn}` } : null;
  const approval = (control: string | undefined): PushSignal | null => control ? { kind: "needs_approval", sessionId, eventKey: `control:${sessionId}:${control}` } : null;
  const running: TurnEvent = { kind: "running", sessionId };

  // Claude Code and Codex.
  if (frame.type === "cc_event" && frame.kind === "term_turn") {
    if (payload.running === true) return running;
    if (payload.running !== false || payload.outcome !== "completed") return null;
    const signal = done(id(payload.turnId) ?? id(payload.eventId) ?? id(payload.requestId));
    // Claude Code's native watcher stamps a completion it watched happen with
    // the transcript row that ended the turn; its replay of a turn that had
    // already finished when the bridge started carries no such row.
    return signal && id(payload.eventId) ? { ...signal, observedLive: true } : signal;
  }
  if (frame.type === "cc_control_request") {
    // A blocking question is not an approval; it has no kind of its own yet.
    if (frame.toolName === "AskUserQuestion") return null;
    return approval(id(frame.controlRequestId));
  }
  // A permission box drawn by the Claude Code terminal UI.
  // ("select" is an AskUserQuestion or other menu, not a permission.)
  if (frame.type === "cc_term_prompt") return frame.kind === "permission" ? approval(id(frame.promptId)) : null;

  // Cursor (live events only; the runtime marks history replays).
  if (frame.type === "cursor_event") {
    if (frame.live === false) return null;
    if ((frame.kind === "activity" || frame.kind === "delivery") && payload.state === "completed") return done(id(payload.intentId));
    if ((frame.kind === "activity" && (payload.state === "working" || payload.state === "running"))
      || (frame.kind === "delivery" && payload.state === "acceptedByACP")) return running;
    if (frame.kind === "permission" || frame.kind === "plan") return approval(id(payload.requestId));
    return null;
  }

  // Grok and the ACP agents (OpenCode, Kimi Code, Hermes, ...).
  if (frame.type === "gb_event") {
    if (frame.kind === "activity_status") {
      if (payload.active === true) return running;
      return payload.active === false && payload.outcome === "completed" ? done(id(payload.requestId)) : null;
    }
    if (frame.kind === "turn_completed" || frame.kind === "turn_ended") {
      const outcome = payload.outcome;
      return outcome === undefined || outcome === "completed" || outcome === "end_turn" ? done(id(payload.requestId)) : null;
    }
    if (frame.kind === "control_request") return approval(id(payload.promptId));
    return null;
  }
  return null;
}

/** The name the phone's session list shows for a catalog row. */
export function sessionDisplayTitle(row: unknown): string | undefined {
  if (!record(row)) return undefined;
  const projection = record(row.projection) ? row.projection : {};
  for (const value of [row.displayName, row.title, projection.title, row.summary]) {
    if (typeof value !== "string") continue;
    const text = value.replace(/\s+/g, " ").trim();
    if (text && !text.startsWith("e2e:")) return text;
  }
  return undefined;
}

const SNAPSHOTS = new Set(["cc_snapshot", "cursor_snapshot", "gb_snapshot"]);

/**
 * One instance per bridge process: remembers catalog titles and makes each
 * event notify once even when the engine re-emits a latched state (rewatch,
 * reconnect, a pending control repeated with every catalog).
 */
export class PushSignalTap {
  private readonly titles = new Map<string, string>();
  private readonly seen = new Set<string>();
  /** Sessions whose running signal this process saw since their last done. */
  private readonly running = new Set<string>();
  constructor(private readonly onSignal: (signal: PushSignal & { sessionTitle?: string }) => void,
    private readonly limits = { titles: 5000, seen: 4096 }) {}

  observe(frame: unknown): void {
    try {
      if (record(frame) && SNAPSHOTS.has(String(frame.type)) && Array.isArray(frame.sessions)) {
        for (const row of frame.sessions) {
          if (!record(row)) continue;
          const sessionId = id(row.sessionId ?? row.id);
          const title = sessionDisplayTitle(row);
          // A row without a name (partial or churn catalog) keeps the last
          // known name, as the phone's list does.
          if (!sessionId || !title) continue;
          this.titles.delete(sessionId);
          this.titles.set(sessionId, title);
          if (this.titles.size > this.limits.titles) this.titles.delete(this.titles.keys().next().value!);
        }
        return;
      }
      const signal = classifyTurnEvent(frame);
      if (!signal) return;
      if (signal.kind === "running") {
        this.running.add(signal.sessionId);
        if (this.running.size > this.limits.titles) this.running.delete(this.running.values().next().value!);
        return;
      }
      if (signal.kind === "done" && !this.running.delete(signal.sessionId) && !("observedLive" in signal)) return;
      if (this.seen.has(signal.eventKey)) return;
      this.seen.add(signal.eventKey);
      if (this.seen.size > this.limits.seen) this.seen.delete(this.seen.values().next().value!);
      const sessionTitle = this.titles.get(signal.sessionId);
      this.onSignal({ kind: signal.kind, sessionId: signal.sessionId, eventKey: signal.eventKey, ...(sessionTitle ? { sessionTitle } : {}) });
    } catch { /* Observation never affects delivery of the frame itself. */ }
  }
}
