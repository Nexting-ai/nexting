import type { SessionNotification } from "@agentclientprotocol/sdk";
import type { AcpPermissionEnd, AcpPermissionMark } from "./acp-permissions.js";

/**
 * ACP transcript records, carried computer → phone (version 1).
 *
 * An ACP agent replays a conversation as a stream of `session/update`
 * notifications (message/thought chunks, tool calls and their updates,
 * plans). The bridge folds that stream into records the way the production
 * app's ACP paper does: adjacent text chunks of one speaker join (a user's only within one message), a tool call
 * and all of its updates are one record, every plan update is its own row.
 * Each record has an absolute position (`seq`) in the conversation. History
 * reads and the live turn use the same fold, so a live record and the same
 * record read later from history have the same position: the phone replaces
 * by position, and a position it has not seen yet means it missed something.
 *
 * Only the fields below are produced. Tool input and output stay compact JSON
 * text (the phone formats them), images travel inline only when small, and
 * session settings (modes, commands, usage, titles) never enter the paper.
 */
export const ACP_RECORD_VERSION = 1;
export const ACP_TEXT_MAX = 256 * 1024;
export const ACP_JSON_MAX = 16 * 1024;
export const ACP_IMAGE_MAX = 256 * 1024;
export const ACP_CONTENT_MAX = 32;
const PLAN_MAX = 64;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic"]);
const IGNORED = new Set(["config_option_update", "available_commands_update", "current_mode_update", "session_info_update", "usage_update"]);

export type AcpSpeaker = "user" | "assistant" | "thought";
export type AcpContent =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data?: string; omitted?: "too_large" | "unsupported" }
  | { type: "diff"; path: string; oldText?: string; newText: string }
  | { type: "terminal"; terminalId: string };
export type AcpPlanEntry = { content: string; status: string; priority?: string };
export type AcpRecord = {
  seq: number;
  kind: "user" | "assistant" | "thought" | "image" | "tool" | "plan" | "activity";
  /** user / assistant / thought: the message text. */
  text?: string;
  /** image: whose message it belongs to, and the picture when small enough. */
  role?: AcpSpeaker;
  mimeType?: string;
  data?: string;
  omitted?: "too_large" | "unsupported";
  /** tool: the native call, as the agent reports it. `input` and `output`
   * are the call's raw input/output as compact JSON text. */
  toolCallId?: string;
  title?: string;
  toolKind?: string;
  status?: string;
  input?: string;
  output?: string;
  content?: AcpContent[];
  /** A permission request of this call: waiting for the phone, or refused
   * (`permissionReason` says why). Absent once approved. Live only. */
  permission?: "pending" | "denied";
  permissionReason?: AcpPermissionEnd;
  /** plan: the agent's task list at this point. */
  entries?: AcpPlanEntry[];
  /** activity: the native update kind this bridge does not draw. */
  update?: string;
  /** user: the phone send this message came from (live only). */
  requestId?: string;
  /** Text or JSON was longer than the bridge carries. */
  truncated?: boolean;
};
/** One change of the fold. `append`: text added to the end of a message
 * record (`offset` = its length before). Otherwise the whole record. */
export type AcpChange = { record: AcpRecord; append?: { offset: number; text: string } };

type Update = SessionNotification["update"];
type Value = Record<string, unknown>;
const object = (value: unknown): value is Value => value !== null && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown, max = ACP_TEXT_MAX): string | undefined => typeof value === "string" ? value.slice(0, max) : undefined;

function json(value: unknown): { text: string; truncated: boolean } | undefined {
  if (value === undefined) return;
  let text: string;
  try { text = JSON.stringify(value) ?? ""; } catch { return; }
  return text.length > ACP_JSON_MAX ? { text: text.slice(0, ACP_JSON_MAX), truncated: true } : { text, truncated: false };
}

function image(block: Value): AcpContent & { type: "image" } {
  const mimeType = typeof block.mimeType === "string" ? block.mimeType.toLowerCase() : "";
  if (!IMAGE_TYPES.has(mimeType)) return { type: "image", mimeType: mimeType.slice(0, 64), omitted: "unsupported" };
  const data = typeof block.data === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(block.data) ? block.data : undefined;
  if (!data) return { type: "image", mimeType, omitted: "unsupported" };
  return data.length > ACP_IMAGE_MAX ? { type: "image", mimeType, omitted: "too_large" } : { type: "image", mimeType, data };
}

/** The text a non-image content block shows (as the production paper reads it). */
function blockText(block: Value): string {
  switch (block.type) {
    case "text": return str(block.text) ?? "";
    case "resource": {
      const resource = object(block.resource) ? block.resource : {};
      return str(resource.text) ?? str(resource.uri, 4096) ?? "";
    }
    case "resource_link": return `${str(block.name, 1024) ?? ""}\n${str(block.uri, 4096) ?? ""}`;
    case "audio": return "[audio]";
    default: return "";
  }
}

function toolContent(value: unknown): AcpContent[] | undefined {
  if (!Array.isArray(value)) return;
  const out: AcpContent[] = [];
  for (const item of value.slice(0, ACP_CONTENT_MAX)) {
    if (!object(item)) continue;
    if (item.type === "content" && object(item.content)) {
      out.push(item.content.type === "image" ? image(item.content) : { type: "text", text: blockText(item.content) });
    } else if (item.type === "diff" && typeof item.path === "string") {
      out.push({ type: "diff", path: item.path.slice(0, 4096), newText: str(item.newText, ACP_JSON_MAX) ?? "",
        ...(typeof item.oldText === "string" ? { oldText: item.oldText.slice(0, ACP_JSON_MAX) } : {}) });
    } else if (item.type === "terminal" && typeof item.terminalId === "string") {
      out.push({ type: "terminal", terminalId: item.terminalId.slice(0, 256) });
    }
  }
  return out;
}

/** Folds one conversation. `live` turns: the phone's own prompt is added with
 * `user()`; a user chunk the agent echoes during a live turn is not a second copy. */
export class AcpFold {
  private records: (AcpRecord | undefined)[] = [];
  private tools = new Map<string, number>();
  /** The text record that the next text chunk of the same speaker continues. */
  private open?: number;
  /** The agent's message ID of that record, when it names its messages. */
  private openMessage?: string;
  private held = 0;
  constructor(private readonly memoryLimit = 16 * 1024 * 1024) {}

  get length(): number { return this.records.length; }

  /** The phone's prompt as the next user record. */
  user(text: string, requestId?: string): AcpChange {
    this.open = undefined;
    const record: AcpRecord = { seq: this.records.length, kind: "user", text: text.slice(0, ACP_TEXT_MAX),
      ...(text.length > ACP_TEXT_MAX ? { truncated: true } : {}), ...(requestId ? { requestId } : {}) };
    this.add(record);
    return { record: { ...record } };
  }

  apply(update: Update, live = false): AcpChange | undefined {
    const value = update as unknown as Value;
    const kind = typeof value.sessionUpdate === "string" ? value.sessionUpdate : "";
    if (IGNORED.has(kind)) return;
    if (kind === "user_message_chunk" || kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      if (live && kind === "user_message_chunk") return;
      const speaker: AcpSpeaker = kind === "user_message_chunk" ? "user" : kind === "agent_message_chunk" ? "assistant" : "thought";
      const block = object(value.content) ? value.content : {};
      if (block.type === "image") {
        this.open = undefined;
        const picture = image(block);
        const record: AcpRecord = { seq: this.records.length, kind: "image", role: speaker, mimeType: picture.mimeType,
          ...(picture.data ? { data: picture.data } : {}), ...(picture.omitted ? { omitted: picture.omitted } : {}) };
        this.add(record);
        return { record: { ...record } };
      }
      const text = blockText(block);
      const current = this.open === undefined ? undefined : this.records[this.open];
      const messageId = typeof value.messageId === "string" && value.messageId ? value.messageId : undefined;
      // A user message replays as one chunk per content block. Without the
      // agent's message IDs two chunks can be two messages (Pi's unanswered
      // prompts) or the agent's own context (Kimi's `<system-reminder>`), so
      // each stands alone, as in the production paper.
      const continues = speaker === "user" ? messageId !== undefined && messageId === this.openMessage : true;
      if (block.type === "text" && current && current.kind === speaker && continues) {
        const offset = current.text?.length ?? 0;
        const room = Math.max(0, ACP_TEXT_MAX - offset);
        const accepted = text.slice(0, room);
        if (accepted.length < text.length) current.truncated = true;
        if (!accepted) return;
        current.text = (current.text ?? "") + accepted;
        this.held += accepted.length;
        this.trim();
        return { record: { ...current }, append: { offset, text: accepted } };
      }
      const record: AcpRecord = { seq: this.records.length, kind: speaker, text, ...(text.length >= ACP_TEXT_MAX ? { truncated: true } : {}) };
      this.add(record);
      // Only a text block continues; a resource or link stands on its own.
      this.open = block.type === "text" ? record.seq : undefined;
      this.openMessage = messageId;
      return { record: { ...record }, append: { offset: 0, text } };
    }
    this.open = undefined;
    if (kind === "tool_call" || kind === "tool_call_update") {
      const id = typeof value.toolCallId === "string" ? value.toolCallId.slice(0, 256) : "";
      if (!id) return;
      let seq = this.tools.get(id);
      let record = seq === undefined ? undefined : this.records[seq];
      if (!record) {
        seq ??= this.records.length;
        record = { seq, kind: "tool", toolCallId: id };
        if (seq === this.records.length) this.add(record); else this.records[seq] = record;
        this.tools.set(id, seq);
      }
      // The first title names the call; later ones may describe transient work.
      if (!record.title && typeof value.title === "string" && value.title) record.title = value.title.slice(0, 1024);
      if (typeof value.kind === "string") record.toolKind = value.kind.slice(0, 64);
      if (typeof value.status === "string") record.status = value.status.slice(0, 64);
      const input = "rawInput" in value ? json(value.rawInput) : undefined;
      if (input) { record.input = input.text; if (input.truncated) record.truncated = true; }
      const output = "rawOutput" in value ? json(value.rawOutput) : undefined;
      if (output) { record.output = output.text; if (output.truncated) record.truncated = true; }
      const content = toolContent(value.content);
      if (content) record.content = content;
      this.held += (input?.text.length ?? 0) + (output?.text.length ?? 0) + 256;
      this.trim();
      return { record: structuredClone(record) };
    }
    if (kind === "plan") {
      const entries = (Array.isArray(value.entries) ? value.entries : []).slice(0, PLAN_MAX).flatMap((entry): AcpPlanEntry[] =>
        object(entry) ? [{ content: str(entry.content, 4096) ?? "", status: str(entry.status, 32) ?? "",
          ...(typeof entry.priority === "string" ? { priority: entry.priority.slice(0, 32) } : {}) }] : []);
      const record: AcpRecord = { seq: this.records.length, kind: "plan", entries };
      this.add(record);
      return { record: structuredClone(record) };
    }
    const record: AcpRecord = { seq: this.records.length, kind: "activity", update: kind.slice(0, 64) || "unknown" };
    this.add(record);
    return { record: { ...record } };
  }

  /** Marks a tool call whose permission request the computer refused. */
  denied(toolCallId: unknown, reason: AcpPermissionEnd = "unavailable"): AcpChange | undefined {
    return this.permission(toolCallId, { state: "denied", reason });
  }
  /** A tool call's permission request: waiting, refused or approved. */
  permission(toolCallId: unknown, mark: AcpPermissionMark): AcpChange | undefined {
    const seq = typeof toolCallId === "string" ? this.tools.get(toolCallId) : undefined;
    const record = seq === undefined ? undefined : this.records[seq];
    if (!record) return;
    delete record.permission; delete record.permissionReason;
    if (mark.state === "pending") record.permission = "pending";
    else if (mark.state === "denied") { record.permission = "denied"; record.permissionReason = mark.reason; }
    return { record: structuredClone(record) };
  }

  /** The newest records that fit in `maxBytes`, oldest first. */
  snapshot(maxBytes: number): { records: AcpRecord[]; startIndex: number; omitted: boolean } {
    const out: AcpRecord[] = [];
    let size = 0, start = this.records.length;
    for (let index = this.records.length - 1; index >= 0; index--) {
      const record = this.records[index];
      if (!record) break;
      const bytes = Buffer.byteLength(JSON.stringify(record));
      if (size + bytes > maxBytes) break;
      size += bytes; out.push(record); start = index;
    }
    out.reverse();
    return { records: structuredClone(out), startIndex: start, omitted: start > 0 };
  }

  /** The text of the assistant records after the newest user record, if that
   * record is `prompt`. */
  answerAfter(prompt: string): string {
    let user = -1;
    for (let index = this.records.length - 1; index >= 0; index--) if (this.records[index]?.kind === "user") { user = index; break; }
    if (user < 0 || this.records[user]?.text?.trim() !== prompt.trim()) return "";
    return this.records.slice(user + 1).filter(record => record?.kind === "assistant").map(record => record!.text ?? "").join("");
  }

  private add(record: AcpRecord): void {
    this.records.push(record);
    this.held += JSON.stringify(record).length;
    this.trim();
  }

  /** Forgets the oldest bodies past the memory limit; positions stay. */
  private trim(): void {
    for (let index = 0; this.held > this.memoryLimit && index < this.records.length - 1; index++) {
      const record = this.records[index];
      if (!record) continue;
      this.held -= JSON.stringify(record).length;
      this.records[index] = undefined;
    }
  }
}

/** The text an older phone shows for a record (role + text history turns and
 * plain live events). */
export function legacyTurn(record: AcpRecord): { role: string; text: string } {
  switch (record.kind) {
    case "user": case "assistant": case "thought": return { role: record.kind, text: record.text ?? "" };
    case "image": return { role: record.role ?? "assistant", text: "[Image]" };
    case "tool": return { role: "tool", text: [record.title, record.status].filter(Boolean).join(" · ") || "Tool" };
    case "plan": return { role: "plan", text: (record.entries ?? []).map(entry => `${entry.status}: ${entry.content}`).join("\n") };
    default: return { role: "activity", text: record.update ?? "" };
  }
}
