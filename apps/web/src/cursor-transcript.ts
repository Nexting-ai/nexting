import type { Frame } from './crypto.js';
import type { Message } from './model.js';
import { ccMedia, type CCBlock } from './cc-transcript.js';

/**
 * Cursor transcript blocks, carried computer → phone.
 *
 * The computer's bridge already emits Cursor content as protected
 * `cursor_event` frames (packages/bridge/cc-bridge/src/cursor/acp-events.ts): live ACP
 * chunks, Desktop transcript records and the bridge's own event journal, and
 * history windows (`history_reconcile` / `history_page`) that nest the same
 * content events. This module reduces them the way the production Cursor
 * reducer does — chunks of one speaker join, stable IDs replace, tool calls
 * keep their name, file and line counts, images keep their reference — and
 * keeps the result as one `CursorBlock` per transcript block instead of
 * flattening it to text.
 *
 * `CursorBlock` is version 1 of that contract. Only the listed fields pass:
 * a tool's input never leaves this module (only its file name, a short key
 * for counting distinct files, its command line and line counts do), image
 * references must be http(s) and unknown fields are dropped.
 *
 * Order and identity: Cursor history has no absolute record index. A block is
 * identified by its stable native ID (Desktop records, tool calls), the
 * person's send (`local:<intentId>`), or the event that started it (the
 * bridge's journal event ID, else its stream sequence). `seq` is the stream
 * sequence of the event that created the block, as in production; the paper
 * keeps transcript order by position. A live event whose stream sequence
 * skips one asks the caller to re-read the newest window (`CursorStreamGate`).
 */
export const CURSOR_BLOCK_VERSION = 1;
export const CURSOR_BLOCK_KINDS = ['user', 'assistant', 'thought', 'tool', 'plan'] as const;
export type CursorBlockKind = typeof CURSOR_BLOCK_KINDS[number];
export type CursorMedia = NonNullable<CCBlock['media']> & { mediaId?: string; thumbMediaId?: string; loading?: boolean; failed?: boolean };
export type CursorBlock = {
  v: 1;
  /** Stable identity on the paper (see module comment). */
  key: string;
  kind: CursorBlockKind;
  text: string;
  /** tool: the tool's own name (Read, Grep, StrReplace, Write, Delete, Shell, …). */
  toolName?: string;
  /** tool: the file's last path component, and a short key that tells two
   * files of the same name apart. The full path stays on the computer. */
  toolFile?: string;
  toolFileKey?: string;
  /** tool: the command line (Shell) or its description. */
  toolCommand?: string;
  additions?: number;
  deletions?: number;
  /** Still receiving chunks. */
  streaming?: true;
  media?: CursorMedia[];
  /** The send this block belongs to (the phone's request ID for its own message). */
  intentId?: string;
  sentAt?: string;
  /** Stream sequence of the event that created the block. */
  seq?: number;
};

const record = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
// The frame codec opens sealed fields before the session sees them. A field
// that still holds an envelope was not opened and is never shown as text.
const str = (value: unknown, max = 1 << 20): string | undefined => typeof value === 'string' && value.length <= max && !value.startsWith('e2e:v1:') ? value : undefined;
const ident = (value: unknown): string | undefined => { const text = str(value, 512); return text && text.trim() ? text : undefined; };
const count = (value: unknown): number | undefined => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
const ROLES: Record<CursorBlockKind, string> = { user: 'user', assistant: 'assistant', thought: 'thought', tool: 'tool', plan: 'assistant' };
const ID_PREFIX = 'cursor:';

function lineCount(text: string | undefined): number {
  return text ? text.split(/\r\n|\r|\n/).length : 0;
}
/** FNV-1a of the full path: tells files apart without carrying the path. */
function pathKey(path: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < path.length; index++) { hash ^= path.charCodeAt(index); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return hash.toString(16).padStart(8, '0');
}
const basename = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;

/** Production `CursorActivityPolicy.details`: what a tool call changed. */
function toolDetails(name: string | undefined, input: Frame | undefined) {
  const path = str(input?.path, 4096) || str(input?.target_directory, 4096) || undefined;
  const command = str(input?.command, 4096) || str(input?.description, 4096) || undefined;
  let additions = 0; let deletions = 0;
  if (name === 'Write') additions = lineCount(str(input?.contents));
  else if (name === 'Delete') deletions = Math.max(1, lineCount(str(input?.contents)));
  else if (name === 'StrReplace') { additions = lineCount(str(input?.new_string)); deletions = lineCount(str(input?.old_string)); }
  return { path, command, additions, deletions };
}

/** Cursor's ACP agent names a tool call by a free title ("Read File",
 * "`ls`", "Edit `/…/a.js`") and a standard ACP `kind`; Desktop records and
 * native history carry Cursor's own tool names. The paper groups tools by
 * those names (Read, Grep, StrReplace, Write, Delete, Shell), so an ACP call
 * takes the name of its kind; other kinds keep their title. */
const ACP_TOOL_NAMES: Record<string, string> = { read: 'Read', search: 'Grep', edit: 'StrReplace', move: 'StrReplace', delete: 'Delete', execute: 'Shell' };
type ToolCall = { name?: string; input?: Frame; additions?: number; deletions?: number; newFile?: boolean };
/** Lines an edit added and removed: the change between the common head and tail. */
function diffCounts(oldText: string | undefined, newText: string): { additions: number; deletions: number } {
  const before = oldText ? oldText.split(/\r\n|\r|\n/) : [];
  const after = newText.split(/\r\n|\r|\n/);
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return { additions: oldText ? after.length - head - tail : lineCount(newText), deletions: before.length - head - tail };
}
/** The tool name, input and diff counts of a Desktop, native or ACP tool block. */
function toolCall(block: Frame): ToolCall {
  const input = record(block.input) ? block.input : record(block.rawInput) ? { ...block.rawInput } : undefined;
  const acpKind = typeof block.kind === 'string' ? ACP_TOOL_NAMES[block.kind] : undefined;
  const call: ToolCall = { name: ident(block.name) ?? acpKind ?? ident(block.title), input };
  // ACP: the call's file is its first location; an edit's change is its diff.
  const location = Array.isArray(block.locations) ? block.locations.find(record) : undefined;
  const diffs = Array.isArray(block.content) ? block.content.filter((item): item is Frame => record(item) && item.type === 'diff' && typeof item.newText === 'string') : [];
  const path = str(location?.path, 4096) ?? str(diffs[0]?.path, 4096);
  if (path && !str(call.input?.path, 4096)) call.input = { ...call.input, path };
  if (diffs.length) {
    let additions = 0; let deletions = 0;
    for (const diff of diffs) {
      const counts = diffCounts(str(diff.oldText), str(diff.newText) ?? '');
      additions += counts.additions; deletions += counts.deletions;
    }
    call.additions = additions; call.deletions = deletions;
    call.newFile = diffs.every(diff => !str(diff.oldText));
    if (call.newFile && call.name === 'StrReplace') call.name = 'Write';
  }
  return call;
}

function pixels(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 100_000 ? Math.floor(value) : undefined;
}
/** An image reference the paper can draw: an http(s) object on the person's
 * own server, or a placeholder the computer is still producing / failed. */
function imageMedia(content: Frame | undefined): CursorMedia | undefined {
  if (content?.type !== 'image') return;
  const base = ccMedia({ ...content, thumbUrl: content.thumbUrl ?? content.thumbnailUrl }) ?? {};
  const media: CursorMedia = { ...base };
  delete media.attachments;
  for (const key of ['width', 'height'] as const) { const value = pixels(content[key]); if (value) media[key] = value; else delete media[key]; }
  if (typeof content.loading === 'boolean') media.loading = content.loading;
  if (content.failed === true) media.failed = true;
  if (!media.url && !media.thumbUrl && media.loading === undefined && media.failed !== true) return;
  media.mimeType ??= 'image/jpeg';
  return media;
}
const readable = (media: CursorMedia) => Boolean(media.thumbUrl || media.url);

type Meta = { seq?: number; eventId?: string; intentId?: string; fallback: string; sentAt?: string };

/** The committed Cursor blocks of a paper with an index by key. */
class CursorPaper {
  readonly blocks: CursorBlock[];
  private index = new Map<string, number>();
  constructor(blocks: CursorBlock[]) {
    this.blocks = blocks;
    this.blocks.forEach((block, position) => { if (!this.index.has(block.key)) this.index.set(block.key, position); });
  }
  private find(key: string): number | undefined {
    const position = this.index.get(key);
    return position !== undefined && this.blocks[position]?.key === key ? position : undefined;
  }
  private append(block: CursorBlock): void {
    this.blocks.push(block);
    if (!this.index.has(block.key)) this.index.set(block.key, this.blocks.length - 1);
  }

  /** Production `CursorSessionReducer.applyContent`. */
  content(event: Frame, meta: Meta): void {
    const block = record(event.block) ? event.block : event;
    const update = str(block.sessionUpdate, 64) ?? '';
    const content = record(block.content) ? block.content : undefined;
    const text = str(block.text) ?? str(content?.text) ?? str(block.title) ?? '';
    const media = imageMedia(content);
    const kind: CursorBlockKind = update === 'user_message_chunk' ? 'user' : update === 'agent_thought_chunk' ? 'thought'
      : update === 'tool_call' || update === 'tool_call_update' ? 'tool' : 'assistant';
    const intentId = meta.intentId ?? ident(event.intentId) ?? ident(block.intentId);
    const explicit = kind === 'user' && intentId ? `local:${intentId}` : ident(block.toolCallId) ?? ident(block.id);
    if (block.mediaUpdate === true) {
      const position = explicit !== undefined ? this.find(explicit) : undefined;
      if (position === undefined || !media) return;
      const target = this.blocks[position];
      // A readable image never falls back to loading or failed.
      if (!readable(media) && target.media?.some(readable)) return;
      target.media = [keepingSize(media, target.media?.[0])];
      return;
    }
    const streaming = update.endsWith('chunk') && block.historical !== true;
    const last = this.blocks.at(-1);
    const key = explicit
      ?? (streaming && last && last.kind === kind && last.intentId === intentId && last.streaming ? last.key
        : media && kind === 'user' && last?.kind === 'user' ? last.key
        : `event:${meta.eventId ?? meta.fallback}`);
    const call = kind === 'tool' ? toolCall(block) : {};
    const name = call.name;
    const input = call.input;
    const position = this.find(key);
    if (position !== undefined) {
      const target = this.blocks[position];
      // A tool's text is its latest title; updates restate it, never extend it.
      if (block.replace === true || (kind === 'tool' && text)) target.text = text;
      else if (text) target.text += text;
      if (streaming) target.streaming = true; else delete target.streaming;
      if (media) appendMedia(target, media, explicit !== undefined);
      if (kind === 'tool') {
        // A new file's diff turns the ACP edit into a write.
        if (!target.toolName) target.toolName = name;
        else if (call.newFile && target.toolName === 'StrReplace') target.toolName = 'Write';
        const details = toolDetails(target.toolName, input);
        if (!target.toolFile && details.path) { target.toolFile = basename(details.path); target.toolFileKey = pathKey(details.path); }
        target.toolCommand ??= details.command;
        const additions = call.additions ?? details.additions, deletions = call.deletions ?? details.deletions;
        if (additions > 0) target.additions = additions;
        if (deletions > 0) target.deletions = deletions;
        clean(target);
      }
      return;
    }
    if (!text && !media && kind !== 'tool') return;
    const next: CursorBlock = { v: 1, key, kind, text };
    if (kind === 'tool') {
      const details = toolDetails(name, input);
      if (name) next.toolName = name;
      if (details.path) { next.toolFile = basename(details.path); next.toolFileKey = pathKey(details.path); }
      if (details.command) next.toolCommand = details.command;
      const additions = call.additions ?? details.additions, deletions = call.deletions ?? details.deletions;
      if (additions) next.additions = additions;
      if (deletions) next.deletions = deletions;
    }
    if (streaming) next.streaming = true;
    if (media) next.media = [media];
    if (intentId) next.intentId = intentId;
    const sentAt = meta.sentAt ?? str(event.sentAt, 64) ?? str(block.createdAt, 64);
    if (sentAt) next.sentAt = sentAt;
    if (meta.seq !== undefined) next.seq = meta.seq;
    this.append(next);
  }

  /** A plan the agent proposed is part of its turn (production prints it). */
  plan(event: Frame, meta: Meta): void {
    const detail = record(event.payload) ? event.payload : {};
    const key = `plan:${ident(event.requestId) ?? meta.eventId ?? meta.fallback}`;
    const next: CursorBlock = { v: 1, key, kind: 'plan', text: str(detail.description) ?? str(detail.content) ?? '' };
    if (meta.seq !== undefined) next.seq = meta.seq;
    const position = this.find(key);
    if (position !== undefined) this.blocks[position] = next; else this.append(next);
  }

  /** Delivery `completed` ends the turn's streaming (the reply may have
   * none): the send's own blocks and everything after the newest prompt. */
  completed(intentId: string | undefined): void {
    let start = 0;
    for (let index = this.blocks.length - 1; index >= 0; index--) if (this.blocks[index].kind === 'user') { start = index; break; }
    this.blocks.forEach((block, index) => {
      if (index >= start || (intentId && block.intentId === intentId)) delete block.streaming;
    });
  }

  /** An activity change stops the newest block streaming. */
  activity(): void {
    const last = this.blocks.at(-1);
    if (last) delete last.streaming;
  }

  /** Production `history_reconcile`: replace known blocks in place, insert new
   * ones before the next known block, keep a readable image over a placeholder. */
  reconcile(snapshot: CursorBlock[]): void {
    let anchor: string | undefined;
    for (const incoming of [...snapshot].reverse()) {
      const block = { ...incoming };
      delete block.streaming;
      const position = this.find(block.key);
      if (position !== undefined) {
        const previous = this.blocks[position];
        if (block.media && !block.media.some(readable) && previous.media?.some(readable)) block.media = previous.media;
        this.blocks[position] = block;
      } else {
        const before = anchor !== undefined ? this.find(anchor) : undefined;
        if (before !== undefined) this.blocks.splice(before, 0, block); else this.blocks.push(block);
        this.index = new Map();
        this.blocks.forEach((item, at) => { if (!this.index.has(item.key)) this.index.set(item.key, at); });
      }
      anchor = block.key;
    }
  }
}

function keepingSize(media: CursorMedia, previous: CursorMedia | undefined): CursorMedia {
  return media.width && media.height ? media : { ...media, ...(previous?.width && previous.height ? { width: previous.width, height: previous.height } : {}) };
}
function appendMedia(block: CursorBlock, media: CursorMedia, stable: boolean): void {
  const items = block.media ?? [];
  const id = media.url ?? media.thumbUrl ?? media.mediaId;
  if (id && items.some(item => item.url === id || item.thumbUrl === id || item.mediaId === id)) return;
  // A stable block republished with its placeholder is the same image.
  if (stable && !readable(media) && items.length) return;
  const placeholder = stable && readable(media) ? items.findIndex(item => !readable(item)) : -1;
  if (placeholder >= 0) items[placeholder] = keepingSize(media, items[placeholder]);
  else items.push(media);
  block.media = items.slice(0, 16);
}
function clean(block: CursorBlock): void {
  for (const key of ['toolName', 'toolFile', 'toolFileKey', 'toolCommand'] as const) if (block[key] === undefined) delete block[key];
}

/** The protected content events inside one history window, in order. */
function contentEvents(events: unknown): Frame[] {
  return Array.isArray(events) ? events.filter((event): event is Frame => record(event) && (event.kind === undefined || event.kind === 'content')) : [];
}

/** Blocks of a history window: one fresh reduction, nothing left streaming. */
export function cursorBlocks(events: unknown): CursorBlock[] {
  const paper = new CursorPaper([]);
  contentEvents(events).forEach((event, index) => {
    const eventId = ident(event.historyEventId);
    paper.content(event, { fallback: eventId ?? `h${index}`, ...(eventId ? { eventId } : {}) });
  });
  for (const block of paper.blocks) delete block.streaming;
  return paper.blocks;
}

/** Message of one block; the legacy role/text stay for older views. */
export function cursorMessage(block: CursorBlock): Message {
  const media = block.media?.filter(readable);
  return { id: ID_PREFIX + block.key, role: ROLES[block.kind], text: block.text, cursor: block,
    ...(media?.length ? { media } : {}) };
}

/** Messages for a Cursor history window (`events` of a history frame). */
export function cursorPaperMessages(events: unknown): Message[] {
  return cursorBlocks(events).map(cursorMessage);
}

const clone = (block: CursorBlock): CursorBlock => ({ ...block, ...(block.media ? { media: block.media.map(item => ({ ...item })) } : {}) });
function split(messages: Message[]) {
  const committed: CursorBlock[] = []; const rest: Message[] = [];
  for (const message of messages) if (message.cursor) committed.push(clone(message.cursor)); else rest.push(message);
  return { paper: new CursorPaper(committed), rest };
}
const join = (paper: CursorPaper, rest: Message[]) => [...paper.blocks.map(cursorMessage), ...rest];

/**
 * Applies one live `cursor_event` of the open conversation to the paper.
 * Returns the new messages, or undefined when the frame is not transcript
 * content. Content and history windows keep transcript order; the person's
 * own bubbles that are not on the computer yet stay last.
 */
export function cursorApply(messages: Message[], frame: Frame): Message[] | undefined {
  if (frame.type !== 'cursor_event') return;
  const payload = record(frame.payload) ? frame.payload : {};
  const seq = count(frame.cursorStreamSequence);
  const meta: Meta = { fallback: ident(frame.eventId) ?? (seq !== undefined ? `s${seq}` : `t${Date.now().toString(36)}`),
    ...(seq !== undefined ? { seq } : {}), ...(ident(frame.eventId) ? { eventId: ident(frame.eventId) } : {}),
    ...(ident(frame.intentId) ? { intentId: ident(frame.intentId) } : {}) };
  const kind = frame.kind;
  if (kind !== 'content' && kind !== 'plan' && kind !== 'delivery' && kind !== 'activity' && kind !== 'history_reconcile') return;
  if (kind === 'delivery' && payload.state !== 'completed') return;
  const { paper, rest } = split(messages);
  if (kind === 'content') paper.content(payload, meta);
  else if (kind === 'plan') paper.plan(payload, meta);
  else if (kind === 'delivery') paper.completed(ident(frame.intentId) ?? ident(payload.intentId));
  else if (kind === 'activity') paper.activity();
  else paper.reconcile(cursorBlocks(payload.events));
  return join(paper, rest);
}

/** Stream sequences of the open conversation's events. The client already
 * drops replays; a skipped sequence means an event never reached the phone. */
export class CursorStreamGate {
  private epoch?: string;
  private last = 0;
  reset(): void { this.epoch = undefined; this.last = 0; }
  /** `gap`: an event in between is missing; `stale`: already seen. */
  observe(frame: Frame): 'ok' | 'gap' | 'stale' {
    const epoch = typeof frame.cursorStreamEpoch === 'string' && frame.cursorStreamEpoch ? frame.cursorStreamEpoch : undefined;
    const sequence = count(frame.cursorStreamSequence);
    if (!epoch || !sequence) return 'ok';
    if (epoch !== this.epoch) {
      // A new stream (the computer restarted): what it said meanwhile is unknown.
      const changed = this.epoch !== undefined;
      this.epoch = epoch; this.last = sequence;
      return changed ? 'gap' : 'ok';
    }
    if (sequence <= this.last) return 'stale';
    const gap = sequence > this.last + 1;
    this.last = sequence;
    return gap ? 'gap' : 'ok';
  }
}

/** The person's own bubble: `before` holds the committed block keys on the
 * paper when it was sent (kept in memory only). */
type Local = Message & { local?: boolean; before?: Set<string> };
/** States in which a bubble may already be on the computer. */
const SETTLES = new Set(['sending', 'unknown', 'received', 'completed']);
const normalized = (text: string) => text.replace(/\s+/g, ' ').trim();
/** Keys of the committed blocks now on the paper (a new bubble's `before`). */
export function cursorCommittedKeys(messages: Message[]): Set<string> {
  return new Set(messages.flatMap(message => message.cursor ? [message.cursor.key] : []));
}

/**
 * Removes the person's own bubbles the computer has committed. The computer
 * echoes a phone send with its request ID (`intentId`), which settles that
 * bubble exactly, whatever its state. A user record without one (typed into
 * Cursor Desktop) settles only a bubble that may have been delivered, by
 * text, and only when the record was not on the paper when the bubble was
 * sent (a restored bubble: only the newest user record). Each committed
 * record settles one bubble, ever (`consumed`, held across updates).
 */
export function cursorSettle(messages: Message[], consumed: Set<string> = new Set()): Message[] {
  const users = messages.filter(message => message.cursor?.kind === 'user' && !consumed.has(message.cursor.key));
  if (!users.length) return messages;
  const newest = [...messages].reverse().find(message => message.cursor?.kind === 'user')?.cursor?.key;
  return messages.filter(message => {
    const local = message as Local;
    if (!local.local) return true;
    let match = users.findIndex(row => row.cursor!.intentId === local.id);
    if (match < 0 && SETTLES.has(local.state ?? '')) {
      match = users.findIndex(row => !row.cursor!.intentId && normalized(row.text) === normalized(local.text)
        && (local.before ? !local.before.has(row.cursor!.key) : row.cursor!.key === newest));
    }
    if (match < 0) return true;
    consumed.add(users[match].cursor!.key);
    users.splice(match, 1);
    return false;
  });
}

/** A local bubble's delivery after a Cursor `delivery` event for its send. */
export function cursorDeliveryState(previous: string | undefined, state: unknown): string | undefined {
  if (state === 'completed') return 'completed';
  if (state === 'acceptedByACP' || state === 'handedOff') return previous === 'completed' ? previous : 'received';
  if (state === 'failedBeforeHandoff') return 'refused';
  if (state === 'unknown') return previous === 'completed' ? previous : 'unknown';
  return previous;
}

export type CursorTodo = { id: string; text: string; completed: boolean };
export type CursorTask = { id: string; title: string; status: string; detail?: string };
export type CursorArtifact = { id: string; title?: string; mimeType?: string; imageData?: string };
/** A read-only view of the working tree's changes (`cursor_scm_request` diff). */
export type CursorReview = { diff: string; truncated: boolean; files: string[]; additions: number; deletions: number; changed: number };
/** `reviewError`: why the newest review could not be read (the computer's error code). */
export type CursorLiveView = { todos: CursorTodo[]; tasks: CursorTask[]; artifacts: CursorArtifact[]; review?: CursorReview; reviewError?: string };
/** An artifact image larger than this stays a labelled placeholder. */
const ARTIFACT_IMAGE_LIMIT = 512 * 1024;
const DIFF_LIMIT = 512 * 1024;

/** Production `parseReview`, read-only (no pull request, no merge). Accepts a
 * `diff` result or a `review` result whose `diff` holds it. */
export function cursorReview(result: unknown): CursorReview | undefined {
  if (!record(result)) return;
  const diff = record(result.diff) ? result.diff : result;
  const raw = str(diff.text, 8 << 20);
  if (raw === undefined) return;
  const text = raw.length > DIFF_LIMIT ? raw.slice(0, DIFF_LIMIT) : raw;
  const lines = text.split('\n');
  const additions = lines.filter(line => line.startsWith('+') && !line.startsWith('+++')).length;
  const deletions = lines.filter(line => line.startsWith('-') && !line.startsWith('---')).length;
  const seen = new Set<string>(); const files: string[] = [];
  for (const line of lines) {
    const path = line.startsWith('+++ b/') || line.startsWith('--- a/') ? line.slice(6) : undefined;
    if (path && path !== '/dev/null' && !seen.has(path) && files.length < 500) { seen.add(path); files.push(path.slice(0, 1024)); }
  }
  const status = record(result.status) ? result.status : undefined;
  return { diff: text, truncated: diff.truncated === true || raw.length > text.length, files, additions, deletions, changed: count(status?.changed) ?? files.length };
}

/** Plan list, background tasks and generated artifacts of the open
 * conversation (the production paper's footer), and its latest review. */
export class CursorLiveState {
  private todos: CursorTodo[] = [];
  private tasks: CursorTask[] = [];
  private artifacts: CursorArtifact[] = [];
  private review?: CursorReview;
  private reviewRequest?: string;
  private reviewError?: string;
  clear(): void { this.todos = []; this.tasks = []; this.artifacts = []; this.review = undefined; this.reviewRequest = undefined; this.reviewError = undefined; }
  /** The review read just asked of the computer: only its refusal is its error. */
  reviewRequested(requestId: string): void { this.reviewRequest = requestId; }
  /** True when the frame changed this state. */
  apply(frame: Frame): boolean {
    if (frame.type === 'cursor_scm_result') {
      const review = cursorReview(frame.result);
      if (!review) return false;
      this.review = review;
      this.reviewError = undefined;
      return true;
    }
    if (frame.type !== 'cursor_event') return false;
    const event = record(frame.payload) ? frame.payload : {};
    if (frame.kind === 'request_error' && this.reviewRequest && event.requestId === this.reviewRequest) {
      this.reviewRequest = undefined;
      // The previous review no longer describes the working tree.
      this.review = undefined;
      this.reviewError = str(event.error, 200) || 'cursor_scm_failed';
      return true;
    }
    const body = record(event.payload) ? event.payload : event;
    if (frame.kind === 'todos') {
      const entries = Array.isArray(body.todos) ? body.todos : Array.isArray(body.items) ? body.items : [];
      this.todos = entries.slice(0, 100).flatMap((item, index) => {
        if (!record(item)) return [];
        const text = str(item.text, 2000) || str(item.title, 2000) || str(item.content, 2000);
        if (!text) return [];
        return [{ id: ident(item.id) ?? `todo:${index}:${text.slice(0, 64)}`, text, completed: item.completed === true || item.status === 'completed' }];
      });
      return true;
    }
    if (frame.kind === 'task') {
      const title = str(body.title, 2000) || str(body.description, 2000);
      if (!title) return false;
      const task: CursorTask = { id: ident(body.id) ?? ident(body.toolCallId) ?? title.slice(0, 512), title, status: str(body.status, 64) || 'running' };
      const detail = str(body.content, 4000);
      if (detail) task.detail = detail;
      const index = this.tasks.findIndex(item => item.id === task.id);
      this.tasks = index >= 0 ? this.tasks.map((item, at) => at === index ? task : item) : [...this.tasks, task].slice(-50);
      return true;
    }
    if (frame.kind === 'artifact') {
      const id = ident(body.artifactId) ?? ident(body.toolCallId);
      if (!id) return false;
      const artifact: CursorArtifact = { id };
      const title = str(body.title, 512); if (title) artifact.title = title;
      const mimeType = str(body.mimeType, 128); if (mimeType) artifact.mimeType = mimeType;
      const data = str(body.imageData, ARTIFACT_IMAGE_LIMIT);
      if (data && /^[A-Za-z0-9+/]*={0,2}$/.test(data)) artifact.imageData = data;
      const index = this.artifacts.findIndex(item => item.id === id);
      this.artifacts = index >= 0 ? this.artifacts.map((item, at) => at === index ? artifact : item) : [...this.artifacts, artifact].slice(-8);
      return true;
    }
    return false;
  }
  view(): CursorLiveView {
    return { todos: this.todos, tasks: this.tasks, artifacts: this.artifacts, ...(this.review ? { review: this.review } : {}),
      ...(this.reviewError ? { reviewError: this.reviewError } : {}) };
  }
}
