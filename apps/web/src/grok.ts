import { mergeGrokToolText } from '../../../packages/bridge/cc-bridge/src/engine/grok/tool-text.js';
import type { Frame } from './crypto.js';
import { historyMessages, messageText, type Message, type Media } from './model.js';

const record = (value: unknown): Frame | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Frame : undefined;
const text = (value: unknown): string => typeof value === 'string' ? value : '';
const roleFor = (kind: string): string => ({ text: 'assistant', user: 'user', thought: 'thought', tool_call: 'tool', tool_call_update: 'tool', plan: 'plan', error: 'error', unavailable: 'error' } as Record<string, string>)[kind] ?? kind;
const mergeable = (role: string): boolean => ['user', 'assistant', 'thought'].includes(role);
const position = (id: string): { epoch: string; offset: number } | undefined => {
  const match = /^(.*):(\d+):\d+$/.exec(id);
  if (!match || !Number.isSafeInteger(Number(match[2]))) return;
  return { epoch: match[1], offset: Number(match[2]) };
};
export type GrokActivity = { active?: boolean; outcome?: string; label?: string; requestId?: string };

/** One instance per conversation. Native disk-follow emits individual line
 * IDs; history folds adjacent chunks under their first line ID. Keep aliases
 * so a history/gap replay replaces that bubble instead of appending it twice. */
export class GrokProjection {
  private items: Message[];
  private aliases = new Map<string, string>();
  private tools = new Map<string, string>();
  private stream?: { id: string; role: string; epoch?: string };
  private source?: { epoch: string; revision: number };
  private anonymous = 0;
  activity: GrokActivity = {};
  historyError = '';
  needsMediaRefresh = false;

  constructor(messages: Message[] = []) {
    this.items = messages.map(message => ({ ...message, role: roleFor(message.role) }));
    for (const item of this.items) this.aliases.set(item.id, item.id);
  }
  get messages(): Message[] { return this.items; }
  adoptHistory(messages: Message[], source?: unknown): void {
    const sourceFrame = record(source);
    if (sourceFrame && typeof sourceFrame.epoch === 'string' && Number.isSafeInteger(sourceFrame.revision)) {
      const source = { epoch: sourceFrame.epoch, revision: Number(sourceFrame.revision) };
      if (this.source && this.source.epoch !== source.epoch) { this.aliases.clear(); this.tools.clear(); this.resetStream(); }
      this.source = { epoch: source.epoch, revision: source.revision };
    }
    this.items = messages;
    for (const item of messages) this.remember(item.id, item.id);
  }
  resetStream(): void { this.stream = undefined; }
  private remember(id: string, canonical: string): void {
    this.aliases.set(id, canonical);
    if (this.aliases.size > 8192) this.aliases.delete(this.aliases.keys().next().value!);
  }
  private newId(): string {
    let id: string;
    do { id = `grok-live:${++this.anonymous}`; } while (this.items.some(item => item.id === id));
    return id;
  }
  replaceHistory(input: unknown): Message[] {
    const payload = record(input);
    const turns = Array.isArray(input) ? input : payload?.turns;
    if (!Array.isArray(turns)) { this.historyError = 'Grok returned an invalid history response.'; return this.items; }
    if (payload?.outcome === 'unavailable') {
      this.historyError = `History unavailable: ${text(record(payload.failure)?.code) || 'unknown'}`;
      return this.items;
    }
    const source = record(payload?.source);
    const nextSource = typeof source?.epoch === 'string' && Number.isSafeInteger(source.revision) && Number(source.revision) >= 0
      ? { epoch: source.epoch, revision: Number(source.revision) } : undefined;
    // Two explicit refreshes can complete in the opposite order. A response
    // from an older prefix of the same native ledger cannot replace newer data.
    if (nextSource && this.source?.epoch === nextSource.epoch && nextSource.revision < this.source.revision) return this.items;
    this.historyError = payload?.outcome === 'partial' ? 'Some history is unavailable. Refresh to try again.' : '';
    this.source = nextSource;
    this.items = [];
    this.aliases.clear(); this.tools.clear(); this.resetStream(); this.needsMediaRefresh = false;
    for (const raw of historyMessages(turns)) {
      const item = { ...raw, role: roleFor(raw.role) };
      const previous = this.items.findIndex(value => value.id === item.id);
      if (previous >= 0) this.items[previous] = item; else this.items.push(item);
      this.remember(item.id, item.id);
    }
    const last = this.items.at(-1);
    if (last && mergeable(last.role) && this.activity.active !== false) this.stream = { id: last.id, role: last.role, epoch: position(last.id)?.epoch };
    return this.items;
  }

  /** True only for transcript/history/activity frames. Routing, approvals and
   * operation receipts remain owned by the application. */
  apply(input: unknown): boolean {
    const frame = record(input);
    if (!frame || frame.type !== 'gb_event') return false;
    const kind = text(frame.kind); const payload = record(frame.payload) ?? {};
    if (kind === 'history_snapshot') { this.replaceHistory(payload); return true; }
    if (kind === 'activity_status') {
      const active = typeof payload.active === 'boolean' ? payload.active : this.activity.active;
      if (active === false || (active === true && this.activity.active === false)) this.resetStream();
      this.activity = { active, ...(text(payload.outcome) ? { outcome: text(payload.outcome) } : {}),
        ...(text(payload.label) ? { label: text(payload.label) } : {}), ...(text(payload.requestId) ? { requestId: text(payload.requestId) } : {}) };
      return true;
    }
    if (['turn_completed', 'turn_ended', 'done', 'cancelled'].includes(kind)) {
      this.resetStream(); this.activity = { active: false, outcome: kind === 'cancelled' ? 'cancelled' : text(payload.outcome) || 'completed', ...(text(payload.requestId) ? { requestId: text(payload.requestId) } : {}) };
      return true;
    }
    if (!['text', 'thought', 'user', 'tool_call', 'tool_call_update', 'plan', 'error', 'unavailable'].includes(kind)) return false;
    const role = roleFor(kind);
    if (role === 'error') { this.resetStream(); this.activity = { active: false, outcome: 'failed', ...(text(payload.requestId) ? { requestId: text(payload.requestId) } : {}) }; }
    const tool = role === 'tool';
    const toolId = text(payload.toolCallId);
    const nativeId = text(payload.mediaTurnId) || text(payload.id);
    const canonical = (nativeId && this.aliases.get(nativeId)) || (toolId && this.tools.get(toolId)) || nativeId;
    let item = canonical ? this.items.find(value => value.id === canonical) : undefined;
    let body = messageText(payload.text ?? payload.content ?? payload.message ?? payload.error ?? frame.payload);
    if (!body && kind === 'plan' && Array.isArray(payload.entries)) body = payload.entries.map((entry: unknown) => {
      const row = record(entry); return row ? [text(row.status), messageText(row.content ?? row.text)].filter(Boolean).join(': ') : '';
    }).filter(Boolean).join('\n');
    const media = Array.isArray(payload.media) ? payload.media.filter(record) : [];
    if (media.some((value: Frame) => !value.url && !value.thumbUrl)) this.needsMediaRefresh = true;
    const readyMedia = media.filter((value: Frame) => value.url || value.thumbUrl) as Media[];
    if (payload.mediaTurnId) {
      // Native live media carries only refs. Keep an existing text bubble and
      // invite a history refresh; never pass local paths to the image loader.
      if (!item) { item = { id: canonical || this.newId(), role, text: body || '[Image — refresh to load]' }; this.items.push(item); }
      if (readyMedia.length) item.media = readyMedia;
      this.remember(item.id, item.id); return true;
    }
    if (!body && !readyMedia.length) return true;
    if (tool) {
      this.resetStream();
      if (!item) { item = { id: canonical || this.newId(), role, text: '' }; this.items.push(item); }
      const mode = text(payload.toolTextMode);
      item.text = mode === 'header' ? mergeGrokToolText(item.text, { header: body })
        : mode === 'body' ? mergeGrokToolText(item.text, { body })
        : mode === 'none' ? item.text : kind === 'tool_call' && item.text.startsWith(body + '\n') ? item.text : body;
      if (toolId) this.tools.set(toolId, item.id);
      if (nativeId) this.remember(nativeId, item.id);
      if (readyMedia.length) item.media = readyMedia;
      return true;
    }
    if (item && nativeId) {
      // A replay of a non-leading line is already folded into this bubble.
      // A leading ID may instead carry the full, newer canonical gap turn.
      if (nativeId === item.id && !item.text.startsWith(body)) item.text = body;
      if (readyMedia.length) item.media = readyMedia;
      return true;
    }
    const at = position(nativeId);
    if (at && this.source?.epoch === at.epoch && at.offset < this.source.revision) return true;
    const live = this.stream && this.stream.role === role && mergeable(role)
      && (!at || !this.stream.epoch || this.stream.epoch === at.epoch)
      ? this.items.find(value => value.id === this.stream!.id) : undefined;
    if (live) { live.text += body; item = live; }
    else { item = { id: nativeId || this.newId(), role, text: body }; this.items.push(item); }
    if (readyMedia.length) item.media = readyMedia;
    if (nativeId) this.remember(nativeId, item.id);
    this.stream = mergeable(role) ? { id: item.id, role, epoch: at?.epoch } : undefined;
    return true;
  }
}
