import type { Frame } from './crypto.js';
import type { Media, Message } from './model.js';
import { messageText, messageTime } from './model.js';

/**
 * Claude Code transcript blocks, carried computer → phone.
 *
 * The computer's bridge already emits one structured record per transcript
 * block (`TranscriptEntry` in packages/bridge/cc-bridge/src/types.ts): history pages
 * (`cc_transcript_result`) and live appends (`transcript_append`) carry the
 * same shape plus the absolute index of each record. This module keeps those
 * fields on the phone instead of flattening them to text, so the native paper
 * can draw tools, thinking, images, todos and per-turn stats the way the
 * production app does.
 *
 * `CCBlock` is version 1 of that contract. Only the listed fields pass; local
 * paths, inline bytes and unknown fields are dropped. A record without a
 * `kind` (a bridge that predates structured history) gets no block and the
 * phone falls back to the message text.
 */
export const CC_BLOCK_VERSION = 1;
export const CC_BLOCK_KINDS = ['user_text', 'assistant_text', 'thinking', 'tool_use', 'tool_result', 'image', 'system', 'task_snapshot', 'task_result'] as const;
export type CCBlockKind = typeof CC_BLOCK_KINDS[number];
export type CCBlock = {
  /** Absolute position of the record in the session's transcript. Stable
   * across pages and live appends; the phone sorts, pages and diffs by it. */
  seq: number;
  kind: CCBlockKind;
  /** tool_use: the tool call ID. Other kinds: the native message ID if any. */
  uuid?: string;
  text?: string;
  /** tool_use: tool name and its input as JSON, kept as separate fields. */
  name?: string;
  inputJson?: string;
  /** tool_result / image / task_result: the tool call they answer. A tool_use
   * without a later tool_result of the same ID is still running while the
   * turn is live; `isError` marks a failed result. */
  toolUseId?: string;
  isError?: boolean;
  subtype?: string;
  /** assistant_text: output tokens of that model message (per-turn stats). */
  outputTokens?: number;
  timestamp?: string;
  /** Image reference: an encrypted object on the person's own server, read and
   * opened by the phone with the session key. Never a local path or bytes. */
  media?: Media & { attachments?: Media[]; attachmentsOnly?: boolean; width?: number; height?: number; sizeBytes?: number; expiresAt?: string; state?: string; kind?: string };
  /** The turn was injected from outside the official terminal window. */
  hiddenOnOfficialWindow?: boolean;
  truncatedChars?: number;
  isApiErrorMessage?: boolean;
};

// Each field with the one type the app decodes. A field of another type is
// dropped, never passed on: one odd value must not stop the whole paper.
const MEDIA_TEXT = ['url', 'thumbUrl', 'filename', 'mimeType', 'e2eSessionId', 'expiresAt', 'state', 'kind', 'mediaId', 'thumbMediaId'] as const;
const MEDIA_COUNT = ['width', 'height', 'sizeBytes'] as const;
const MEDIA_FLAG = ['encrypted', 'attachmentsOnly'] as const;
const record = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
// The frame codec opens sealed fields before the session sees them. A field
// that still holds an envelope was not opened and is never shown as text.
const str = (value: unknown, max = 1 << 20): string | undefined => typeof value === 'string' && value.length <= max && !value.startsWith('e2e:v1:') ? value : undefined;
const kinds = new Set<string>(CC_BLOCK_KINDS);

export function ccMedia(value: unknown, depth = 0): CCBlock['media'] | undefined {
  if (!record(value)) return;
  const out: Frame = {};
  for (const key of MEDIA_TEXT) if (typeof value[key] === 'string' && (value[key] as string).length <= 4096) out[key] = value[key];
  // Older relays sent the object lifetime as epoch milliseconds.
  if (typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt)) out.expiresAt = new Date(value.expiresAt).toISOString();
  for (const key of MEDIA_COUNT) if (Number.isSafeInteger(value[key]) && (value[key] as number) >= 0) out[key] = value[key];
  for (const key of MEDIA_FLAG) if (typeof value[key] === 'boolean') out[key] = value[key];
  // A media address must be an absolute http(s) reference; never a file path.
  for (const key of ['url', 'thumbUrl']) if (typeof out[key] === 'string' && !/^https?:\/\//i.test(out[key] as string)) delete out[key];
  if (depth === 0 && Array.isArray(value.attachments)) {
    const attachments = value.attachments.slice(0, 16).map(item => ccMedia(item, 1)).filter((item): item is NonNullable<typeof item> => !!item);
    if (attachments.length) out.attachments = attachments;
  }
  return Object.keys(out).length ? out as CCBlock['media'] : undefined;
}

/** The block of one bridge transcript record at absolute index `seq`. */
export function ccBlock(entry: unknown, seq: number): CCBlock | undefined {
  if (!record(entry) || !Number.isSafeInteger(seq) || seq < 0) return;
  const kind = typeof entry.kind === 'string' ? entry.kind : undefined;
  if (!kind || !kinds.has(kind)) return;
  const block: CCBlock = { seq, kind: kind as CCBlockKind };
  const text = str(entry.text);
  if (text !== undefined) block.text = text;
  for (const key of ['uuid', 'name', 'toolUseId', 'subtype', 'timestamp'] as const) {
    const value = str(entry[key], 512);
    if (value) block[key] = value;
  }
  const input = str(entry.inputJson);
  if (input !== undefined) block.inputJson = input;
  if (typeof entry.isError === 'boolean') block.isError = entry.isError;
  if (entry.hiddenOnOfficialWindow === true) block.hiddenOnOfficialWindow = true;
  if (entry.isApiErrorMessage === true) block.isApiErrorMessage = true;
  for (const key of ['outputTokens', 'truncatedChars'] as const) {
    const value = entry[key];
    if (Number.isSafeInteger(value) && (value as number) >= 0) block[key] = value as number;
  }
  const media = ccMedia(entry.media);
  if (media) block.media = media;
  return block;
}

const ROLES: Record<string, string> = { user_text: 'user', assistant_text: 'assistant', tool_use: 'tool', tool_result: 'tool' };

/** Messages for Claude Code transcript records starting at absolute index
 * `start`. Keeps the legacy role/text for older views, adds the block, and
 * keeps structural records (tool results, task updates) even when empty. */
export function ccMessages(entries: unknown, start = 0): Message[] {
  if (!Array.isArray(entries) || !Number.isSafeInteger(start) || start < 0) return [];
  return entries.flatMap((entry, offset) => {
    if (!record(entry)) return [];
    const seq = start + offset;
    const block = ccBlock(entry, seq);
    const kind = String(entry.kind ?? entry.role ?? entry.type ?? 'assistant');
    const role = ROLES[kind] ?? kind;
    const text = messageText(entry.text ?? entry.content ?? entry.message)
      || (entry.name ? `${String(entry.name)}\n${String(entry.inputJson ?? '')}`.trim() : '');
    if (!block && !text) return [];
    const at = messageTime(entry);
    const media = block?.media?.url || block?.media?.thumbUrl ? [block.media as Media] : undefined;
    // Same identity as other history rows: the native ID, else the absolute index.
    const id = String(entry.id ?? entry.uuid ?? `history:${seq}`);
    return [{ id, role, text, ...(media ? { media } : {}), ...(at === undefined ? {} : { at }), ...(block ? { block } : {}) }];
  });
}

/** Highest absolute index already on the paper, or -1. */
export function ccLastSeq(messages: Message[]): number {
  let last = -1;
  for (const message of messages) if (message.block && message.block.seq > last) last = message.block.seq;
  return last;
}

type Local = Message & { local?: boolean };
/** States in which the person's own bubble may already be on the computer. */
const SETTLES = new Set(['sending', 'unknown', 'received', 'completed']);
/**
 * Whether a committed user record is the computer's copy of a local bubble.
 * The transcript carries no request ID, so only a bubble that may have been
 * delivered (sending / unknown / received) can settle, and only against a
 * record written at or after it was sent (both times known). A refused,
 * failed or still-waiting bubble provably did not reach the computer and is
 * never removed by text.
 */
export function ccSettles(local: Local, committed: Message): boolean {
  return SETTLES.has(local.state ?? '') && committed.role === 'user' && committed.text.trim() === local.text.trim()
    && Number.isFinite(committed.at) && Number.isFinite(local.at) && (committed.at as number) >= (local.at as number) - 120000;
}

/**
 * Applies a live `transcript_append` to the paper: records replace their
 * absolute index, the paper stays in transcript order, and the person's own
 * unconfirmed bubbles stay after it until the computer's copy arrives.
 *
 * `gap: true` asks the caller to re-read the newest window. An append that
 * does not continue the records on the paper (including the first append on
 * a paper that has none yet) is not applied, so the paper never shows a hole.
 * A record without a known kind is kept as a text row but not indexed.
 */
export function ccAppend(messages: Message[], payload: Frame): { messages: Message[]; gap: boolean } {
  const start = Number.isSafeInteger(payload.startIndex) && (payload.startIndex as number) >= 0 ? payload.startIndex as number : undefined;
  if (start === undefined) return { messages, gap: true };
  const last = ccLastSeq(messages);
  if (start > last + 1) return { messages, gap: true };
  const incoming = ccMessages(payload.entries, start);
  const indexed = incoming.filter(message => message.block);
  const loose = incoming.filter(message => !message.block);
  const bySeq = new Map<number, Message>();
  const other: Local[] = [];
  for (const message of messages) {
    if (message.block) bySeq.set(message.block.seq, message);
    else other.push(message);
  }
  for (const message of indexed) bySeq.set(message.block!.seq, message);
  const committed = [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, message]) => message);
  // Rows without a block keep their place after the records they followed.
  const looseIds = new Set(loose.map(message => message.id));
  const legacy = [...other.filter(message => !message.local && !looseIds.has(message.id)), ...loose];
  // Each committed copy settles at most one bubble, oldest first.
  const arrived = indexed.filter(message => message.role === 'user');
  const local = other.filter(message => {
    if (!message.local) return false;
    const match = arrived.findIndex(row => ccSettles(message, row));
    if (match < 0) return true;
    arrived.splice(match, 1);
    return false;
  });
  return { messages: [...committed, ...legacy, ...local], gap: loose.length > 0 };
}

/** Live state of the open Claude Code conversation that is not a transcript
 * record: the official terminal's status line, the background subagents and
 * the streaming token count. Cleared when the conversation changes. */
export type CCLiveView = {
  verb?: string; tip?: string; error?: string;
  /** Seconds the current turn has run, as shown by the official terminal, and
   * the phone clock (ms) when it was observed. */
  elapsedSeconds?: number; observedAt?: number;
  outputTokens?: number;
  usageTokens?: number;
  agents: Frame[];
};
const ROSTER_FIELDS = ['toolUseId', 'agentId', 'agentType', 'description', 'status', 'startedAt', 'endedAt', 'activity'] as const;
export class CCLiveState {
  private tui: Omit<CCLiveView, 'agents' | 'usageTokens'> = {};
  private usage?: number;
  private agents: Frame[] = [];
  /** Latest terminal turn signal. The terminal probe reports `running`
   * without a request ID (for example an Esc stop before any output). */
  running?: boolean;
  clear(): void { this.tui = {}; this.usage = undefined; this.agents = []; this.running = undefined; }
  /** True when the frame was live state of this conversation. */
  apply(frame: Frame, now = Date.now()): boolean {
    if (frame.type !== 'cc_event') return false;
    const payload = record(frame.payload) ? frame.payload : {};
    if (frame.kind === 'tui_status') {
      const next: CCLiveView = { agents: [] };
      for (const key of ['verb', 'tip', 'error'] as const) { const value = str(payload[key], 400); if (value) next[key] = value; }
      if (Number.isFinite(payload.elapsed_seconds) && (payload.elapsed_seconds as number) >= 0) {
        next.elapsedSeconds = Math.floor(payload.elapsed_seconds as number); next.observedAt = now;
      }
      if (Number.isSafeInteger(payload.output_tokens) && (payload.output_tokens as number) >= 0) next.outputTokens = payload.output_tokens as number;
      const { agents: _, ...tui } = next;
      this.tui = tui;
      return true;
    }
    if (frame.kind === 'usage') {
      this.usage = Number.isSafeInteger(payload.output_tokens) ? payload.output_tokens as number : undefined;
      return true;
    }
    if (frame.kind === 'subagent_roster') {
      this.agents = (Array.isArray(payload.agents) ? payload.agents : []).filter(record).slice(0, 64).flatMap(agent => {
        const out: Frame = {};
        for (const key of ROSTER_FIELDS) { const value = str(agent[key], 2000); if (value) out[key] = value; }
        for (const key of ['durationMs', 'tokens']) if (Number.isSafeInteger(agent[key])) out[key] = agent[key];
        return typeof out.toolUseId === 'string' && typeof out.status === 'string' ? [out] : [];
      });
      return true;
    }
    if (frame.kind === 'term_turn' && typeof payload.running === 'boolean') {
      this.running = payload.running;
      // The turn ended: its status line and streaming count no longer apply.
      if (!payload.running) { this.tui = {}; this.usage = undefined; }
      return false;
    }
    return false;
  }
  view(): CCLiveView {
    return { ...this.tui, ...(this.usage === undefined ? {} : { usageTokens: this.usage }), agents: this.agents };
  }
}
