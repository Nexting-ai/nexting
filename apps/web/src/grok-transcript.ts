import { mergeGrokToolText } from '../../../packages/bridge/cc-bridge/src/engine/grok/tool-text.js';
import type { Frame } from './crypto.js';
import type { Media, Message } from './model.js';
import { messageText } from './model.js';

/**
 * Grok Build transcript blocks, carried computer → phone.
 *
 * The computer's Grok bridge already reads the session's `updates.jsonl`
 * into records: history pages (`history_snapshot` of `gb_history`, format 2)
 * fold adjacent chunks into one turn under its first line's ID, and the live
 * tail (`gb_event` text/thought/user/tool_call/…) carries each line's ID.
 * Both IDs are `<source epoch>:<byte offset>:<sub>`, so a record's position in
 * its source is stable across pages, live lines and replays; the phone uses
 * it to order rows, to drop replays of lines a read already folded, and to
 * tell which of the person's own messages a record can be the copy of.
 *
 * `GrokBlock` is version 1 of that contract. Only the listed fields pass:
 * native kind, record ID and position, tool call ID, an unreadable-record
 * issue, and image references (state, server address, never a local path or
 * bytes). Everything else the bridge or the ACP update carries (raw tool
 * input, locations, content arrays) is dropped. A history entry without a
 * known kind (a bridge that predates format 2) gets no block and the phone
 * falls back to the message text.
 */
export const GROK_BLOCK_VERSION = 1;
export const GROK_BLOCK_KINDS = ['user', 'thought', 'text', 'tool_call', 'plan', 'error', 'unavailable'] as const;
export type GrokBlockKind = typeof GROK_BLOCK_KINDS[number];
export type GrokMedia = {
  /** Canonical attachment reference (`<record id>:<index>`); the computer
   * resolves it again on request (`gb_history_media`). */
  ref?: string;
  state?: 'pending' | 'ready' | 'unavailable';
  reason?: string;
  retryable?: boolean;
  url?: string;
  thumbUrl?: string;
  mediaId?: string;
  thumbMediaId?: string;
  filename?: string;
  mimeType?: string;
  encrypted?: boolean;
  e2eSessionId?: string;
  width?: number;
  height?: number;
  sizeBytes?: number;
  expiresAt?: string;
};
export type GrokBlock = {
  v: typeof GROK_BLOCK_VERSION;
  kind: GrokBlockKind;
  /** Native record ID. */
  id: string;
  /** Position in the source: epoch, byte offset of the record's first line
   * and sub-record. Absent for slot IDs of an older bridge. */
  epoch?: string;
  offset?: number;
  sub?: number;
  /** Absolute history slot when the record came from a history page. */
  slot?: number;
  toolCallId?: string;
  /** The record could not be read on the computer. */
  issue?: { code: string; retryable: boolean };
  incomplete?: boolean;
  media?: GrokMedia[];
};
export type GrokMessage = Message & { grok?: GrokBlock; local?: boolean; floor?: number };

const record = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
// The frame codec opens sealed fields before the session sees them. A field
// that still holds an envelope was not opened and is never shown as text.
const str = (value: unknown, max = 1 << 20): string | undefined => typeof value === 'string' && value.length <= max && !value.startsWith('e2e:v1:') ? value : undefined;
const count = (value: unknown): number | undefined => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
const kinds = new Set<string>(GROK_BLOCK_KINDS);
const ID = /^[^\u0000-\u001f\u007f]{1,256}$/;
const MEDIA_STATES = new Set(['pending', 'ready', 'unavailable']);
const MEDIA_REASONS = new Set(['source_missing', 'unsupported', 'transfer_failed', 'decode_failed']);
const ROLES: Record<string, string> = { user: 'user', thought: 'thought', text: 'assistant', tool_call: 'tool', tool_call_update: 'tool', plan: 'plan', error: 'error', unavailable: 'error' };
/** Live kinds that paint a row. */
const CONTENT = new Set(['text', 'thought', 'user', 'tool_call', 'tool_call_update', 'plan', 'error', 'unavailable']);

/** Epoch, byte offset and sub-record of a native record ID. */
export function grokPosition(id: unknown): { epoch: string; offset: number; sub: number } | undefined {
  if (typeof id !== 'string' || id.length > 256) return;
  const match = /^(.+):(\d{1,15}):(\d{1,6})$/.exec(id);
  if (!match || match[1].endsWith(':slot')) return;
  const offset = Number(match[2]); const sub = Number(match[3]);
  return Number.isSafeInteger(offset) && Number.isSafeInteger(sub) ? { epoch: match[1], offset, sub } : undefined;
}

/** One attachment reference. An address must be an absolute http(s) URL of
 * the person's server; a local path, a file URL or inline bytes never pass. */
export function grokMedia(value: unknown): GrokMedia | undefined {
  if (!record(value)) return;
  const out: GrokMedia = {};
  const ref = str(value.ref, 512);
  if (ref && ID.test(ref)) out.ref = ref;
  if (typeof value.state === 'string' && MEDIA_STATES.has(value.state)) out.state = value.state as GrokMedia['state'];
  if (typeof value.reason === 'string' && MEDIA_REASONS.has(value.reason)) out.reason = value.reason;
  if (typeof value.retryable === 'boolean') out.retryable = value.retryable;
  if (typeof value.encrypted === 'boolean') out.encrypted = value.encrypted;
  for (const key of ['url', 'thumbUrl'] as const) {
    const address = str(value[key], 4096);
    if (address && /^https?:\/\//i.test(address)) out[key] = address;
  }
  for (const key of ['mediaId', 'thumbMediaId', 'e2eSessionId', 'expiresAt'] as const) {
    const field = str(value[key], 256);
    if (field) out[key] = field;
  }
  const mime = str(value.mimeType, 128);
  if (mime && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mime)) out.mimeType = mime;
  // Only the file's own name: a directory never reaches the phone.
  const name = str(value.filename, 1024)?.split(/[\\/]/).filter(Boolean).at(-1);
  if (name && name.length <= 255) out.filename = name;
  for (const key of ['width', 'height', 'sizeBytes'] as const) {
    const field = count(value[key]);
    if (field !== undefined) out[key] = field;
  }
  return Object.keys(out).length ? out : undefined;
}

function mediaList(value: unknown): GrokMedia[] | undefined {
  if (!Array.isArray(value)) return;
  const out = value.slice(0, 32).map(grokMedia).filter((item): item is GrokMedia => !!item);
  return out.length ? out : undefined;
}

/** The block of one Grok record: a history turn (with its absolute `slot`)
 * or a live payload of `kind`. */
export function grokBlock(entry: unknown, kind: unknown, slot?: number): GrokBlock | undefined {
  if (!record(entry)) return;
  const native = kind === 'tool_call_update' ? 'tool_call' : kind;
  if (typeof native !== 'string' || !kinds.has(native)) return;
  const id = str(entry.mediaTurnId, 256) || str(entry.id, 256);
  if (!id || !ID.test(id)) return;
  const block: GrokBlock = { v: GROK_BLOCK_VERSION, kind: native as GrokBlockKind, id };
  const at = grokPosition(id);
  if (at) { block.epoch = at.epoch; block.offset = at.offset; block.sub = at.sub; }
  if (slot !== undefined && Number.isSafeInteger(slot) && slot >= 0) block.slot = slot;
  const tool = str(entry.toolCallId, 256);
  if (tool && ID.test(tool) && native === 'tool_call') block.toolCallId = tool;
  if (record(entry.issue) && typeof entry.issue.code === 'string' && ['record_unreadable', 'unsupported_record'].includes(entry.issue.code))
    block.issue = { code: entry.issue.code, retryable: entry.issue.retryable === true };
  if (entry.incomplete === true) block.incomplete = true;
  const media = mediaList(entry.media);
  if (media) block.media = media;
  return block;
}

const shownMedia = (block?: GrokBlock): Media[] | undefined => {
  const ready = block?.media?.filter(item => item.url || item.thumbUrl) as Media[] | undefined;
  return ready?.length ? ready : undefined;
};

/** Messages for a Grok history page whose first turn is absolute slot `start`.
 * Turns keep their native ID; a legacy turn without a known kind is a text row. */
export function grokMessages(entries: unknown, start = 0): GrokMessage[] {
  if (!Array.isArray(entries) || !Number.isSafeInteger(start) || start < 0) return [];
  const seen = new Set<string>();
  return entries.flatMap((entry, offset) => {
    if (!record(entry)) return [];
    const slot = start + offset;
    const block = grokBlock(entry, entry.kind, slot);
    const kind = String(entry.kind ?? entry.role ?? entry.type ?? 'text');
    const text = str(entry.text) ?? (block ? '' : messageText(entry.content ?? entry.message));
    if (!block && !text) return [];
    // A repeated ID in one page keeps the first row; the identity stays unique.
    let id = block?.id ?? (typeof entry.id === 'string' && entry.id ? entry.id : `history:${slot}`);
    if (seen.has(id)) id = `${id}#${slot}`;
    seen.add(id);
    const media = shownMedia(block);
    return [{ id, role: ROLES[kind] ?? kind, text, ...(media ? { media } : {}), ...(block ? { grok: block } : {}) }];
  });
}

/** Live state of the open Grok conversation: the official TUI status line. */
export type GrokLive = { active: boolean; label?: string; phase?: string; startedAt?: string; outcome?: string };
export type GrokSource = { epoch: string; revision: number };

/**
 * The open Grok conversation's paper: history pages, the live tail and the
 * person's own messages. One instance per conversation.
 *
 * - Live chunks of one streaming answer or thought join the row they
 *   continue (the Mac's history folds them the same way).
 * - A tool call and its updates are one row (`toolCallId`).
 * - A replay of a record already on the paper replaces it, never a second
 *   row; a line a history read already folded into a row is dropped.
 * - A record from a different source than the paper's read (the session file
 *   was replaced) is not painted: `gap` asks the session to re-read the
 *   newest window, so the paper never shows a hole. A source that stays
 *   different after that read is accepted.
 * - The person's unconfirmed bubbles stay after the computer's records.
 */
export class GrokTranscript {
  private items: GrokMessage[] = [];
  private aliases = new Map<string, string>();
  private tools = new Map<string, string>();
  private stream?: { id: string; role: string; epoch?: string };
  private source?: GrokSource;
  private healed = new Set<string>();
  private anonymous = 0;
  private activitySeen = false;
  live: GrokLive = { active: false };
  /** GrokProjection compatibility for the session's activity checks. */
  get activity(): { active?: boolean } { return { active: this.live.active } }
  /** A frame did not continue the paper; the session re-reads and clears it. */
  gap = false;
  /** Media references the paper still needs resolved. */
  pendingMedia = new Set<string>();

  get messages(): GrokMessage[] { return this.items; }
  get sourceEpoch(): string | undefined { return this.source?.epoch; }

  /** A history read (or the session's own edit of the paper). With `source`,
   * live rows the read already covers leave the paper. */
  adoptHistory(messages: GrokMessage[], source?: unknown): void {
    const next = record(source) && typeof source.epoch === 'string' && source.epoch && count(source.revision) !== undefined
      ? { epoch: source.epoch, revision: count(source.revision)! } : undefined;
    let rows = messages;
    if (next) {
      if (this.source && this.source.epoch !== next.epoch) { this.aliases.clear(); this.tools.clear(); this.stream = undefined; }
      if (!this.source || this.source.epoch !== next.epoch || next.revision >= this.source.revision) this.source = next;
      const read = new Set(messages.filter(m => m.grok?.slot !== undefined).map(m => m.id));
      rows = messages.filter(m => {
        if (m.local || m.grok?.slot !== undefined || read.has(m.id)) return true;
        const at = grokPosition(m.grok?.id ?? m.id);
        return !(at && at.epoch === this.source!.epoch && at.offset < this.source!.revision);
      });
    }
    this.items = rows;
    for (const item of rows) {
      this.remember(item.id, item.id);
      if (item.grok?.toolCallId) this.tools.set(item.grok.toolCallId, item.id);
      for (const media of item.grok?.media ?? []) if (media.ref && media.state === 'pending' && !media.url) this.pendingMedia.add(media.ref);
    }
    if (next) {
      // A read ends with the turn still streaming: its next chunk continues
      // the last row, unless the computer said the turn is over.
      const last = rows.filter(m => !m.local).at(-1);
      this.stream = last && ['assistant', 'thought'].includes(last.role) && (this.live.active || !this.activitySeen)
        ? { id: last.id, role: last.role, epoch: last.grok?.epoch } : undefined;
    } else if (this.stream && !rows.some(m => m.id === this.stream!.id)) this.stream = undefined;
  }

  private remember(id: string, canonical: string): void {
    this.aliases.set(id, canonical);
    if (this.aliases.size > 8192) this.aliases.delete(this.aliases.keys().next().value!);
  }
  private newId(): string {
    let id: string;
    do { id = `grok-live:${++this.anonymous}`; } while (this.items.some(item => item.id === id));
    return id;
  }
  /** Inserts a computer row before the person's unconfirmed bubbles, at its
   * source position among rows of the same source. A bubble the computer has
   * received keeps its place: the rows that answer it come after it. */
  private insert(row: GrokMessage): void {
    const at = row.grok?.offset !== undefined ? row.grok : undefined;
    let index = this.items.length;
    while (index > 0 && this.items[index - 1].local && !RECEIVED.has(this.items[index - 1].state ?? '')) index -= 1;
    if (at) {
      for (let i = 0; i < index; i += 1) {
        const other = this.items[i].grok;
        if (!other || other.epoch !== at.epoch || other.offset === undefined) continue;
        if (other.offset > at.offset! || (other.offset === at.offset && (other.sub ?? 0) > (at.sub ?? 0))) { index = i; break; }
      }
    }
    this.items.splice(index, 0, row);
  }

  /** True for transcript and activity frames of this conversation. */
  apply(input: unknown): boolean {
    const frame = record(input) ? input : undefined;
    if (!frame || frame.type !== 'gb_event') return false;
    const kind = typeof frame.kind === 'string' ? frame.kind : '';
    const payload = record(frame.payload) ? frame.payload : {};
    if (kind === 'activity_status') {
      this.activitySeen = true;
      const active = typeof payload.active === 'boolean' ? payload.active : this.live.active;
      if (!active || !this.live.active) this.stream = undefined;
      const next: GrokLive = { active };
      for (const key of ['label', 'startedAt', 'outcome'] as const) { const value = str(payload[key], 200); if (value) next[key] = value; }
      const phase = str(payload.tuiPhase, 64);
      if (phase) next.phase = phase;
      // A later phase of the same turn keeps the turn's start.
      if (active && this.live.active && !next.startedAt && this.live.startedAt) next.startedAt = this.live.startedAt;
      this.live = next;
      return true;
    }
    if (['turn_completed', 'turn_ended', 'done', 'cancelled'].includes(kind)) {
      this.activitySeen = true;
      this.stream = undefined;
      this.live = { active: false, outcome: kind === 'cancelled' ? 'cancelled' : str(payload.outcome, 64) || 'completed' };
      return true;
    }
    if (kind === 'history_media') { this.resolveMedia(payload); return true; }
    if (!CONTENT.has(kind)) return false;
    if (kind === 'error') { this.activitySeen = true; this.stream = undefined; this.live = { active: false, outcome: 'failed' }; }
    const role = ROLES[kind];
    const nativeId = str(payload.mediaTurnId, 256) || str(payload.id, 256) || '';
    const at = grokPosition(nativeId);
    // A record of another source than the paper's read: re-read once.
    if (at && this.source && at.epoch !== this.source.epoch && !this.healed.has(at.epoch)) {
      this.healed.add(at.epoch);
      this.gap = true;
      return true;
    }
    const block = nativeId ? grokBlock(payload, kind) : undefined;
    const toolId = role === 'tool' ? str(payload.toolCallId, 256) ?? '' : '';
    const canonical = (nativeId && this.aliases.get(nativeId)) || (toolId && this.tools.get(toolId)) || nativeId;
    let item = canonical ? this.items.find(value => value.id === canonical && !value.local) : undefined;
    const body = str(payload.text) ?? str(record(payload.content) ? payload.content.text : undefined) ?? str(payload.error) ?? '';
    const media = mediaList(payload.media);
    if (payload.mediaTurnId) {
      // Images announced for a turn: references only, resolved on request.
      if (!item) {
        if (!block) return true;
        item = { id: canonical || this.newId(), role, text: body, grok: block };
        this.insert(item);
      }
      if (media) this.mergeMedia(item, media);
      this.remember(item.id, item.id);
      return true;
    }
    if (!body && !media) return true;
    if (role === 'tool') {
      this.stream = undefined;
      if (!item) {
        item = { id: canonical || this.newId(), role, text: '', ...(block ? { grok: { ...block, ...(toolId ? { toolCallId: toolId } : {}) } } : {}) };
        this.insert(item);
      }
      const mode = str(payload.toolTextMode, 16);
      item.text = mode === 'header' ? mergeGrokToolText(item.text, { header: body })
        : mode === 'body' ? mergeGrokToolText(item.text, { body })
        : mode === 'none' ? item.text : kind === 'tool_call' && item.text.startsWith(body + '\n') ? item.text : body;
      if (toolId) this.tools.set(toolId, item.id);
      if (nativeId) this.remember(nativeId, item.id);
      if (media) this.mergeMedia(item, media);
      return true;
    }
    if (item && nativeId) {
      // A replay of a non-leading line is already folded into this row; a
      // leading ID may carry the full, newer text of the whole turn.
      if (nativeId === item.id && !item.text.startsWith(body)) item.text = body;
      if (media) this.mergeMedia(item, media);
      return true;
    }
    // A line the history read already folded into a row.
    if (at && this.source?.epoch === at.epoch && at.offset < this.source.revision) return true;
    const open = this.stream && this.stream.role === role && ['assistant', 'thought'].includes(role)
      && (!at || !this.stream.epoch || this.stream.epoch === at.epoch)
      ? this.items.find(value => value.id === this.stream!.id) : undefined;
    if (open) { open.text += body; item = open; }
    else {
      item = { id: nativeId || this.newId(), role, text: body, ...(block ? { grok: block } : {}) };
      this.insert(item);
    }
    if (media) this.mergeMedia(item, media);
    if (nativeId) this.remember(nativeId, item.id);
    this.stream = ['assistant', 'thought'].includes(role) ? { id: item.id, role, epoch: at?.epoch } : undefined;
    return true;
  }

  private mergeMedia(item: GrokMessage, incoming: GrokMedia[]): void {
    const current = item.grok?.media ?? [];
    const merged = incoming.map(next => ({ ...(current.find(old => old.ref && old.ref === next.ref) ?? {}), ...next }));
    for (const old of current) if (!old.ref || !merged.some(next => next.ref === old.ref)) merged.push(old);
    if (item.grok) item.grok = { ...item.grok, media: merged.slice(0, 32) };
    const shown = shownMedia(item.grok);
    if (shown) item.media = shown;
    for (const media of merged) if (media.ref && media.state === 'pending' && !media.url) this.pendingMedia.add(media.ref);
  }

  /** `history_media`: fresh state and addresses for attachment references. */
  private resolveMedia(payload: Frame): void {
    if (this.source && typeof payload.sourceEpoch === 'string' && payload.sourceEpoch !== this.source.epoch) return;
    const items = Array.isArray(payload.items) ? payload.items.slice(0, 64).map(grokMedia).filter((m): m is GrokMedia => !!m?.ref) : [];
    for (const media of items) {
      this.pendingMedia.delete(media.ref!);
      const row = this.items.find(item => item.grok?.media?.some(old => old.ref === media.ref));
      if (row) this.mergeMedia(row, [media]);
    }
  }

  /** Up to eight references to resolve, each asked for once until retried. */
  takeMediaRequest(): string[] {
    const refs = [...this.pendingMedia].slice(0, 8);
    for (const ref of refs) this.pendingMedia.delete(ref);
    return refs;
  }
  /** The person asked to retry an image. */
  retryMedia(ref: string): boolean {
    if (!this.items.some(item => item.grok?.media?.some(media => media.ref === ref))) return false;
    this.pendingMedia.add(ref);
    return true;
  }
}

/** The typed words of a prompt: attachment markup and the official prompt
 * wrapper are not part of it (production `GrokSendDeliveryPolicy.promptKey`). */
export function grokPromptKey(raw: string): string {
  let text = raw.trim();
  if (text.startsWith('<user_query>')) text = text.replace(/<\/?user_query>/g, '').trim();
  text = text.replace(/!\[(?:\\\]|[^\]])*\]\([^)]*\)/g, '').replace(/\[Image #\d+\]/g, '');
  return text.replace(/\s+/g, ' ').trim();
}

/** The highest record offset on the paper in `epoch`, or -1: a bubble sent
 * now can only be settled by a record written after it. */
export function grokFloor(messages: GrokMessage[], epoch?: string): number {
  let floor = -1;
  for (const message of messages) {
    const block = message.grok;
    if (!message.local && block?.offset !== undefined && (!epoch || block.epoch === epoch) && block.offset > floor) floor = block.offset;
  }
  return floor;
}

/** The computer confirmed it received the person's bubble. */
const RECEIVED = new Set(['received', 'completed']);
/** States in which the person's own bubble may already be on the computer. */
const SETTLES = new Set(['sending', 'unknown', 'received', 'completed']);
/** Whether user record `copy` is the computer's copy of bubble `local`:
 * same typed words, written after the bubble was sent (past its floor in the
 * paper's source). An earlier identical prompt never settles a new one. */
export function grokSettles(local: GrokMessage, copy: GrokMessage, epoch?: string): boolean {
  if (!local.local || !SETTLES.has(local.state ?? '') || copy.local || copy.role !== 'user' || copy.grok?.offset === undefined) return false;
  if (!Number.isSafeInteger(local.floor)) return false;
  // Without a read source only a bubble sent on an empty paper can settle:
  // every record is then written after it.
  if (epoch ? copy.grok.epoch !== epoch || copy.grok.offset <= (local.floor as number) : local.floor !== -1) return false;
  return grokPromptKey(copy.text) === grokPromptKey(local.text) && grokPromptKey(local.text) !== '';
}

/** Removes the person's bubbles the computer has since recorded. Each user
 * record settles at most one bubble, ever (`consumed`, held by the session). */
export function grokSettle(messages: GrokMessage[], epoch: string | undefined, consumed: Set<string> = new Set()): GrokMessage[] {
  const users = messages.filter(m => !m.local && m.role === 'user' && m.grok && !consumed.has(m.id));
  if (!users.length || !messages.some(m => m.local)) return messages;
  return messages.filter(message => {
    if (!message.local) return true;
    const match = users.findIndex(row => grokSettles(message, row, epoch));
    if (match < 0) return true;
    consumed.add(users[match].id);
    users.splice(match, 1);
    return false;
  });
}
