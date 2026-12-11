// An ACP agent's `session/request_permission`, answered from the phone.
//
// The request waits (the agent's tool waits with it) while the phone shows an
// approval card. It reaches the phone the way Grok's requests do: a
// `control_request` event, the session row's `pendingPromptId`, and a
// `control_resolved` event when it ends. The phone answers with
// `gb_control_response`, naming one of the options the agent offered.
//
// Every request ends exactly once: the phone's answer, a stop, or the end of
// the turn (including the turn's own time cap) or of the agent's process, as
// in the official app and Grok. No timer guesses that the phone went away.
// All but an approval reply `cancelled` or a reject option to the agent, and
// the tool row says why.
import { randomUUID } from "node:crypto";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";

/** Why a request ended without approval. */
export type AcpPermissionEnd = "rejected" | "stopped" | "ended" | "unavailable";
/** The tool row's permission state: waiting, refused (with why), or approved. */
export type AcpPermissionMark = { state: "pending" } | { state: "denied"; reason: AcpPermissionEnd } | { state: "allowed" };

type Option = { optionId: string; name: string; kind: string };
type Pending = {
  promptId: string; sessionId: string; title: string; options: Option[]; payload: Record<string, unknown>;
  toolCallId?: string; settled: boolean;
  resolve: (value: RequestPermissionResponse) => void; mark: (toolCallId: string, mark: AcpPermissionMark) => void;
};
type Emit = (sessionId: string, kind: string, payload: Record<string, unknown>) => void;

const KINDS = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);
const DETAIL_MAX = 16 * 1024;
const PER_SESSION = 8, TOTAL = 64, ANSWERED = 1024;
const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max: number) => typeof value === "string" && value ? value.slice(0, max) : undefined;
/** Large inputs travel as the start of their JSON text. */
function capped(value: unknown): unknown {
  if (value === undefined) return undefined;
  let json: string;
  try { json = JSON.stringify(value) ?? ""; } catch { return undefined; }
  return json.length <= DETAIL_MAX ? value : json.slice(0, DETAIL_MAX) + "…";
}

export class AcpPermissions {
  private readonly queues = new Map<string, Pending[]>();
  private readonly answered = new Set<string>();
  private readonly epoch = randomUUID().slice(0, 8);
  private total = 0;
  constructor(private readonly emit: Emit, private readonly changed: () => void = () => {},
    private readonly log: (line: string) => void = line => console.error(line)) {}

  /** The agent asks. Resolves with the phone's choice or `cancelled`. Requests
   * without an approval option, or past the limits, are refused at once. */
  ask(params: RequestPermissionRequest, signal: AbortSignal | undefined,
    mark: (toolCallId: string, mark: AcpPermissionMark) => void): Promise<RequestPermissionResponse> {
    const tool = object(params?.toolCall) ? params.toolCall as Record<string, unknown> : {};
    const toolCallId = text(tool.toolCallId, 256);
    const refuse = () => { if (toolCallId) mark(toolCallId, { state: "denied", reason: "unavailable" }); return Promise.resolve(cancelled); };
    const sessionId = text(params?.sessionId, 256);
    const options = (Array.isArray(params?.options) ? params.options : []).flatMap((raw): Option[] => {
      const option: Record<string, unknown> = object(raw) ? raw : {};
      const optionId = text(option.optionId, 256), kind = text(option.kind, 32);
      return optionId && kind && KINDS.has(kind) ? [{ optionId, kind, name: text(option.name, 200) ?? optionId }] : [];
    });
    const queue = sessionId ? this.queues.get(sessionId) ?? [] : [];
    if (!sessionId || signal?.aborted || !options.some(option => option.kind.startsWith("allow"))
      || new Set(options.map(option => option.optionId)).size !== options.length
      || queue.length >= PER_SESSION || this.total >= TOTAL) return refuse();
    const title = text(tool.title, 300) ?? "";
    const locations = (Array.isArray(tool.locations) ? tool.locations : []).slice(0, 16).flatMap(location =>
      object(location) && typeof location.path === "string" ? [{ path: location.path.slice(0, 4096), ...(typeof location.line === "number" ? { line: location.line } : {}) }] : []);
    const payload: Record<string, unknown> = { sessionId, options, toolCall: {
      ...(toolCallId ? { toolCallId } : {}), ...(title ? { title } : {}), ...(text(tool.kind, 64) ? { kind: text(tool.kind, 64) } : {}),
      ...(tool.rawInput !== undefined ? { rawInput: capped(tool.rawInput) } : {}),
      ...(tool.rawInput === undefined && Array.isArray(tool.content) ? { content: capped(tool.content.slice(0, 16)) } : {}),
      ...(locations.length ? { locations } : {}) } };
    return new Promise(resolve => {
      const pending: Pending = { promptId: `acp-${this.epoch}-${randomUUID()}`, sessionId, title, options, payload, toolCallId,
        settled: false, resolve, mark };
      queue.push(pending); this.queues.set(sessionId, queue); this.total++;
      signal?.addEventListener("abort", () => this.settle(pending, cancelled, "ended"), { once: true });
      if (queue[0] === pending) this.show(pending);
    });
  }

  /** The phone's `gb_control_response`. Only the shown request of that
   * session accepts it, once; anything else is acknowledged as stale. */
  answer(frame: Record<string, unknown>): void {
    const sessionId = typeof frame.sessionId === "string" ? frame.sessionId : "";
    const promptId = typeof frame.promptId === "string" ? frame.promptId.slice(0, 256) : "";
    if (!sessionId || !promptId) return;
    const current = this.queues.get(sessionId)?.[0];
    if (!current || current.promptId !== promptId) {
      const alreadyAnswered = this.answered.has(promptId);
      this.emit(sessionId, "control_resolved", { promptId, ok: true, ...(alreadyAnswered ? { alreadyAnswered } : { reason: "stale" }) });
      return;
    }
    const allow = frame.allow === true;
    const asked = object(frame.payload) && typeof frame.payload.optionId === "string" ? frame.payload.optionId : undefined;
    const option = asked !== undefined ? current.options.find(item => item.optionId === asked)
      : allow ? undefined : current.options.find(item => item.kind === "reject_once");
    // The decision and the option must agree; an approval must name an offered option.
    if ((asked !== undefined && !option) || (option && option.kind.startsWith("allow") !== allow) || (allow && !option)) {
      this.emit(sessionId, "control_resolved", { promptId, ok: false, reason: "no_matching_option" });
      return;
    }
    this.settle(current, option ? { outcome: { outcome: "selected", optionId: option.optionId } } : cancelled, allow ? undefined : "rejected");
  }

  /** Ends every request of a session (stop, turn end, process exit). */
  cancelSession(sessionId: string, reason: AcpPermissionEnd): void {
    for (const pending of [...this.queues.get(sessionId) ?? []]) this.settle(pending, cancelled, reason);
  }
  /** The request the phone should show for a session row. */
  pendingFor(sessionId: string): { pendingPromptId: string; pendingPromptTitle: string } | undefined {
    const current = this.queues.get(sessionId)?.[0];
    return current ? { pendingPromptId: current.promptId, pendingPromptTitle: current.title } : undefined;
  }
  /** Sends the shown requests again (after a catalog, e.g. on reconnect). */
  replay(): void { for (const queue of this.queues.values()) if (queue[0]) this.request(queue[0]); }
  stop(): void { for (const sessionId of [...this.queues.keys()]) this.cancelSession(sessionId, "ended"); }

  private request(pending: Pending) {
    this.emit(pending.sessionId, "control_request", { promptId: pending.promptId, title: pending.title, payload: pending.payload });
  }
  private show(pending: Pending) {
    if (pending.toolCallId) pending.mark(pending.toolCallId, { state: "pending" });
    this.request(pending);
    // Count only: the request's content stays out of the computer's log.
    this.log(`acp_permission_waiting pending=${this.total}`);
    this.changed();
  }
  private settle(pending: Pending, response: RequestPermissionResponse, reason?: AcpPermissionEnd) {
    if (pending.settled) return;
    pending.settled = true; this.total--;
    const queue = this.queues.get(pending.sessionId) ?? [];
    const shown = queue[0] === pending;
    queue.splice(queue.indexOf(pending), 1);
    if (!queue.length) this.queues.delete(pending.sessionId);
    this.answered.add(pending.promptId);
    if (this.answered.size > ANSWERED) this.answered.delete(this.answered.values().next().value!);
    pending.resolve(response);
    if (pending.toolCallId) pending.mark(pending.toolCallId, reason ? { state: "denied", reason } : { state: "allowed" });
    if (shown) {
      this.emit(pending.sessionId, "control_resolved", { promptId: pending.promptId, ok: true, ...(reason ? { reason } : {}) });
      if (reason && reason !== "rejected") this.log(`acp_permission_${reason}`);
      if (queue[0]) this.show(queue[0]); else this.changed();
    }
  }
}
