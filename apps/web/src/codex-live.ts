import type { Frame } from './crypto.js';
import { historyMessages, messageText, type Message } from './model.js';

const record = (value: unknown): Frame | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Frame : undefined;
const text = (value: unknown): string => typeof value === 'string' ? value : '';
const roleFor = (role: string) => role === 'assistant_text' ? 'assistant' : role === 'reasoning_summary' ? 'thought' : role === 'tool_use' || role === 'tool_result' ? 'tool' : role;

/** Native Codex deltas are cumulative snapshots when itemId/turnId are
 * present. Completion repeats that snapshot, emits assistant(uuid), then a
 * push-only transcript_append. All three refer to one visible native item. */
export class CodexLiveProjection {
  private items: Message[];
  private keyed = new Map<string, string>();
  private toolResults = new Map<string, string>();
  private legacy?: Message;
  private anonymous = 0;
  constructor(messages: Message[] = []) { this.items = messages.map(message => ({ ...message, role: roleFor(message.role) })); }
  get messages(): Message[] { return this.items; }
  adoptHistory(messages: Message[]): void {
    this.items = messages;
    if (this.legacy) this.legacy = this.items.find(item => item.id === this.legacy!.id);
  }
  resetStream(): void { this.legacy = undefined; }
  replaceHistory(entries: unknown): Message[] {
    this.items = historyMessages(entries).map(message => ({ ...message, role: roleFor(message.role) }));
    this.keyed.clear(); this.toolResults.clear(); this.resetStream(); return this.items;
  }
  private newId(): string {
    let id: string;
    do { id = `codex-live:${++this.anonymous}`; } while (this.items.some(item => item.id === id));
    return id;
  }
  private put(id: string, role: string, body: string): Message {
    const existing = this.items.find(item => item.id === id);
    if (existing) { existing.role = role; existing.text = body; return existing; }
    const item = { id, role, text: body }; this.items.push(item); return item;
  }
  /** Routing, operation receipts, approval requests and error presentation are
   * application-owned. Their handlers may call resetStream on terminal errors. */
  apply(input: unknown): boolean {
    const frame = record(input);
    if (!frame || frame.type !== 'cc_event') return false;
    const kind = text(frame.kind); const payload = record(frame.payload) ?? {};
    if (kind === 'term_turn' || kind === 'activity_status' || kind === 'status') {
      if (kind === 'term_turn' || payload.active === false || payload.state === 'idle') this.resetStream();
      return false;
    }
    if (kind === 'result_error' || kind === 'auth_expired') { this.resetStream(); return false; }
    if (kind === 'transcript_append') {
      // The native adapter deliberately omits startIndex on its push feed.
      // Its entries have no UUID and are not a second transcript source.
      if (!Number.isSafeInteger(payload.startIndex) || Number(payload.startIndex) < 0 || payload.pushOnly === true) return true;
      if (!Array.isArray(payload.entries)) return true;
      const entries = payload.entries.map((entry: unknown, index: number) => ({ ...record(entry), index: Number(payload.startIndex) + index }));
      for (const message of historyMessages(entries)) {
        const previous = this.items.findIndex(item => item.id === message.id);
        const item = { ...message, role: roleFor(message.role) };
        if (previous >= 0) this.items[previous] = item; else this.items.push(item);
      }
      this.resetStream(); return true;
    }
    if (kind === 'reasoning_summary') {
      const id = text(payload.id); const index = Number.isSafeInteger(payload.summaryIndex) ? payload.summaryIndex : 0;
      if (id) this.put(`${id}:${index}`, 'thought', messageText(payload.text));
      this.resetStream(); return true;
    }
    if (kind === 'tool_use' || kind === 'tool_call') {
      const id = text(payload.id) || this.newId();
      this.put(id, 'tool', [text(payload.name ?? payload.toolName) || 'Tool', JSON.stringify(payload.input ?? payload, null, 2)].join('\n'));
      this.resetStream(); return true;
    }
    if (kind === 'tool_result') {
      const id = text(payload.tool_use_id) || this.newId();
      const result = messageText(payload.content) || JSON.stringify(payload.content ?? '');
      const item = this.items.find(value => value.id === id);
      if (this.toolResults.get(id) !== result) {
        if (item) item.text += '\n' + result; else this.put(id, 'tool', result);
        this.toolResults.set(id, result);
      }
      this.resetStream(); return true;
    }
    if (kind === 'user') {
      const body = messageText(payload.text ?? payload.content);
      if (body) this.put(text(payload.uuid) || this.newId(), 'user', body);
      this.resetStream(); return true;
    }
    if (kind === 'assistant') {
      const uuid = text(payload.uuid);
      const id = uuid ? (Number.isSafeInteger(payload.index) && Number(payload.index) > 0 ? `${uuid}:${payload.index}` : uuid) : this.legacy?.id || this.newId();
      const existing = this.items.find(item => item.id === id);
      const legacy = this.legacy?.role === 'assistant' ? this.legacy : undefined;
      if (legacy && existing && legacy !== existing) this.items = this.items.filter(item => item !== legacy);
      if (legacy && !existing) { legacy.id = id; legacy.text = messageText(payload.text); }
      else this.put(id, 'assistant', messageText(payload.text));
      this.resetStream(); return true;
    }
    if (kind !== 'stream_text_delta' && kind !== 'stream_thinking_delta') return false;
    const body = messageText(payload.text ?? payload.delta ?? payload.content);
    const role = kind === 'stream_thinking_delta' ? 'thought' : 'assistant';
    const itemId = text(payload.itemId); const turnId = text(payload.turnId);
    if (itemId && turnId) {
      const key = JSON.stringify([turnId, itemId, role]);
      const id = this.keyed.get(key) ?? itemId;
      const existing = this.items.find(item => item.id === id);
      this.put(id, role, payload.replace === true ? body : (existing?.text ?? '') + body);
      this.keyed.set(key, id); this.resetStream();
      if (this.keyed.size > 2048) this.keyed.delete(this.keyed.keys().next().value!);
      return true;
    }
    if (!this.legacy || this.legacy.role !== role) {
      this.legacy = { id: this.newId(), role, text: '' }; this.items.push(this.legacy);
    }
    this.legacy.text = payload.replace === true ? body : this.legacy.text + body;
    if (payload.streaming === false) this.resetStream();
    return true;
  }
}
