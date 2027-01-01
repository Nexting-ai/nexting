import { isAcpEngine, usesAgentChannel } from "../../../packages/bridge/cc-bridge/src/selfhost/agent-engines.js";
import type { Frame } from './crypto.js';
import type { Engine } from './client.js';
import { historyMessages, type Message } from './model.js';
import { cursorMessages } from './cursor.js';
import { ccMessages } from './cc-transcript.js';
import { codexMessages } from './codex-transcript.js';
import { acpMessages } from './acp-transcript.js';
import { grokMessages } from './grok-transcript.js';
import { refusalMessage } from './session-capabilities.js';

const record = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export const HISTORY_LIMITS = { messages: 10000, events: 40000, bytes: 16 * 1024 * 1024 } as const;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
export class HistoryBudget {
  private held = new Map<object, number>();
  constructor(readonly maxBytes = 32 * 1024 * 1024) {}
  reserve(owner: object, size: number): boolean {
    const total = [...this.held.entries()].reduce((sum, [key, value]) => sum + (key === owner ? 0 : value), 0);
    if (total + size > this.maxBytes) return false;
    this.held.set(owner, size); return true;
  }
  clear(): void { this.held.clear(); }
}
export function historyFailureMessage(code: unknown): string {
  const value = typeof code === 'string' ? code : 'unavailable';
  const refusal = refusalMessage(value);
  if (refusal) return `This history is not available here. ${refusal}`;
  if (value === 'cursor_selfhost_history_unavailable') return 'This older Cursor conversation has no verified history source here. Read it in Cursor on your computer. Your displayed messages are kept.';
  if (['history_source_changed', 'source_changed', 'cursor_selfhost_history_cursor_stale'].includes(value)) return 'The history source changed. Refresh to open its latest window before loading earlier records. Your displayed messages are kept.';
  if (['history_record_too_large', 'cursor_selfhost_history_too_large'].includes(value)) return 'A history record is too large to display here. Read it on your computer. Your displayed messages are kept.';
  const safe = /^[a-zA-Z0-9_.:-]{1,100}$/.test(value) ? value : 'unavailable';
  return `Could not load history (${safe}). Your displayed messages are kept. Try Refresh again.`;
}
export function mergeHistory(earlier: Message[], current: Message[]): Message[] {
  const newer = new Map(current.map(message => [message.id, message]));
  const seen = new Set<string>(); const result: Message[] = [];
  for (const message of [...earlier, ...current]) {
    if (seen.has(message.id)) continue;
    seen.add(message.id); result.push(newer.get(message.id) ?? message);
  }
  return result;
}
function messagesFor(engine: Engine, entries: unknown, start = 0): Message[] {
  if (engine === 'cursor') return cursorMessages(entries);
  if (engine === 'cc') return ccMessages(entries, start);
  if (engine === 'codex') return codexMessages(entries, start);
  if (isAcpEngine(engine)) return acpMessages(entries, start);
  if (engine === 'grok') return grokMessages(entries, start);
  const normalized = Array.isArray(entries) ? entries.map((entry, index) => record(entry) ? { ...entry, index: start + index } : entry) : [];
  return historyMessages(normalized).map(message => ({ ...message, role: ({ assistant_text: 'assistant', reasoning_summary: 'thought', tool_use: 'tool', tool_result: 'tool', text: 'assistant', thought: 'thought', tool_call: 'tool' } as Record<string, string>)[message.role] ?? message.role }));
}
type Boundary = { start: number; epoch?: string } | { cursor: Frame };
type Pending = { id: string; older: boolean; before?: Boundary; base: Message[] };
export type HistoryRead = { messages?: Message[]; error?: string; older: boolean };

/** One per conversation, retained across view changes. Requests are cancelled
 * on view/connection changes; late responses can never mutate a new read. */
export class HistoryWindow {
  private boundary?: Boundary;
  private pending?: Pending;
  private cursorEvents: Frame[] = [];
  private cursorRendered: Message[] = [];
  loaded = false;
  atBeginning = false;
  /** Cursor: projects a history window's events (the native app keeps
   * structured Cursor blocks; the browser keeps its text rows). */
  cursorProjection: (events: unknown) => Message[] = cursorMessages;
  constructor(readonly engine: Engine, private readonly budget = new HistoryBudget()) {}
  get busy(): boolean { return Boolean(this.pending); }
  get hasOlder(): boolean { return Boolean(this.boundary); }
  get requestId(): string { return this.pending?.id ?? ''; }
  cancel(): void { this.pending = undefined; }
  legacyRead(messages: Message[]): boolean {
    const size = bytes(messages);
    if (messages.length > HISTORY_LIMITS.messages || size > HISTORY_LIMITS.bytes || !this.budget.reserve(this, size)) return false;
    this.pending = undefined; this.boundary = undefined; this.cursorEvents = []; this.cursorRendered = []; this.loaded = true; this.atBeginning = false;
    return true;
  }
  begin(id: string, current: Message[], older = false): Frame {
    if (older && !this.boundary) throw new Error('There are no earlier records to load.');
    if (older && this.pending) throw new Error('Wait for the current history read.');
    this.pending = { id, older, before: this.boundary, base: current.map(message => ({ ...message })) };
    if (this.engine === 'cursor') return older ? { historyBefore: (this.boundary as { cursor: Frame }).cursor } : {};
    if (usesAgentChannel(this.engine)) return older
      ? { historyFormat: 1, beforeIndex: (this.boundary as { start: number }).start, expectedSourceEpoch: (this.boundary as { epoch?: string }).epoch, tail: 200, limit: 200 }
      : { historyFormat: 1, tail: 200, limit: 200 };
    return { historyFormat: 1, maxBytes: 768 * 1024, ...(older
      ? { fromIndex: Math.max(0, (this.boundary as { start: number }).start - 200), limit: Math.min(200, (this.boundary as { start: number }).start), preferTail: true, expectedSourceEpoch: (this.boundary as { epoch?: string }).epoch }
      : { tail: 200, limit: 200, preferTail: true }) };
  }
  fail(id: string, error: string): HistoryRead | undefined {
    if (this.pending?.id !== id) return;
    const older = this.pending.older; this.pending = undefined; return { older, error };
  }
  accept(frame: Frame, current: Message[]): HistoryRead | undefined {
    const request = this.pending; if (!request) return;
    const payload = usesAgentChannel(this.engine) || this.engine === 'cursor' ? frame.payload : frame;
    if (!record(payload)) return;
    const ids = Array.isArray(payload.requestIds) ? payload.requestIds : [payload.requestId];
    if (!ids.includes(request.id)) return;
    const failure = (reason: string) => this.fail(request.id, `${reason} Your current conversation is kept. Refresh to read its latest history.`);
    if (payload.error || payload.notFound || payload.outcome === 'unavailable') return this.fail(request.id, historyFailureMessage(payload.error ?? (record(payload.failure) ? payload.failure.code : undefined)));
    let loaded: Message[]; let boundary: Boundary | undefined;
    let nextCursorEvents = this.cursorEvents; let nextCursorRendered = this.cursorRendered;
    if (this.engine === 'cursor') {
      if (!Array.isArray(payload.events)) return failure('Cursor returned an invalid history page.');
      if (request.older && (!same(payload.requestedBefore, (request.before as { cursor: Frame })?.cursor) || frame.kind !== 'history_page')) return failure('The history boundary changed.');
      if (request.older && (same(payload.before, payload.requestedBefore) || (!payload.events.length && payload.before))) return failure('The history page did not advance.');
      if (payload.before !== null && payload.before !== undefined && !record(payload.before)) return failure('Cursor returned an invalid history boundary.');
      const eventKey = (event: Frame) => typeof event.historyEventId === 'string' ? event.historyEventId : undefined;
      const incoming = payload.events.filter(record);
      const raw = request.older ? [...incoming, ...this.cursorEvents] : incoming;
      const seen = new Set<string>();
      const combined = raw.filter(event => { const id = eventKey(event); if (!id) return true; if (seen.has(id)) return false; seen.add(id); return true; });
      if (combined.length > HISTORY_LIMITS.events || bytes(combined) > HISTORY_LIMITS.bytes) return failure('This browser history window is full.');
      loaded = this.cursorProjection(combined);
      if (request.older) {
        const prior = new Map(this.cursorRendered.map(message => [message.id, message]));
        loaded = mergeHistory(loaded, current.filter(message => !prior.has(message.id) || !same(prior.get(message.id), message)));
      }
      nextCursorEvents = combined; nextCursorRendered = this.cursorProjection(combined);
      if (record(payload.before)) boundary = { cursor: payload.before };
    } else {
      const entries = usesAgentChannel(this.engine) ? payload.turns : payload.entries;
      const epoch = usesAgentChannel(this.engine) ? (record(payload.source) ? payload.source.epoch : undefined) : payload.sourceEpoch;
      if (!Array.isArray(entries) || (request.older && (!integer(payload.startIndex) || entries.length === 0))) return failure('The computer returned an invalid history window.');
      const start = integer(payload.startIndex) ? payload.startIndex : 0;
      if (request.older && usesAgentChannel(this.engine) && payload.sourceValidation !== 'exact-prefix-v1') return failure('This computer did not verify the history source.');
      if (request.older && (epoch !== (request.before as { epoch?: string }).epoch || start >= (request.before as { start: number }).start)) return failure('The history source changed.');
      loaded = messagesFor(this.engine, entries, start);
      if (start > 0 && typeof epoch === 'string' && epoch && (!usesAgentChannel(this.engine) || payload.sourceValidation === 'exact-prefix-v1')) boundary = { start, epoch };
    }
    if (!request.older) {
      // A late snapshot cannot delete or roll back native content received
      // after this request was issued. Unchanged old rows may be replaced.
      const base = new Map(request.base.map(message => [message.id, message]));
      loaded = mergeHistory(loaded, current.filter(message => !base.has(message.id) || !same(base.get(message.id), message)));
    } else if (this.engine !== 'cursor') loaded = mergeHistory(loaded, current);
    const heldBytes = bytes(loaded) + bytes(nextCursorEvents);
    if (loaded.length > HISTORY_LIMITS.messages || heldBytes > HISTORY_LIMITS.bytes || !this.budget.reserve(this, heldBytes)) return failure('This browser history window is full.');
    this.cursorEvents = nextCursorEvents; this.cursorRendered = nextCursorRendered;
    this.boundary = boundary; this.loaded = true; this.atBeginning = this.engine === 'cursor' ? payload.before === null : payload.startIndex === 0; this.pending = undefined;
    return { messages: loaded, older: request.older, ...(payload.outcome === 'partial' ? { error: 'Some records could not be read. The available history is shown.' } : {}) };
  }
}

export type ScrollAnchor = { id: string; offset: number; scrollTop: number; height: number };
export function captureHistoryAnchor(container: HTMLElement): ScrollAnchor | undefined {
  const top = container.getBoundingClientRect().top;
  const row = Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]')).find(item => item.getBoundingClientRect().bottom > top);
  if (!row?.dataset.messageId) return;
  return { id: row.dataset.messageId, offset: row.getBoundingClientRect().top, scrollTop: container.scrollTop, height: container.scrollHeight };
}
export function restoreHistoryAnchor(container: HTMLElement, anchor: ScrollAnchor): void {
  const row = Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]')).find(item => item.dataset.messageId === anchor.id);
  container.scrollTop = row ? container.scrollTop + row.getBoundingClientRect().top - anchor.offset
    : anchor.scrollTop + container.scrollHeight - anchor.height;
}
