import type { Frame } from './crypto.js';
import { historyMessages, type Message } from './model.js';
import { GrokProjection, type GrokActivity } from './grok.js';

/**
 * ACP agent transcript records (OpenCode, Kimi Code, Hermes, OpenClaw,
 * DeepSeek Harness, Pi, Antigravity), carried computer → phone.
 *
 * The bridge folds an agent's native `session/update` stream into records
 * (packages/bridge/cc-bridge/src/selfhost/acp-transcript.ts): messages, thoughts,
 * images, tool calls with their status, input, output and content, plans and
 * native activity, each at an absolute position `seq`. History reads and the
 * live turn share those positions, so the phone replaces by position and
 * treats a position it has not reached yet as a hole: the record is not
 * painted and the newest window is read again.
 *
 * `AcpBlock` is version 1 of that contract. Only the listed fields pass, with
 * size limits; images are inline only when small. A history turn without
 * `acp` (a bridge that predates records) falls back to its text.
 */
export const ACP_BLOCK_VERSION = 1;
export const ACP_BLOCK_KINDS = ['user', 'assistant', 'thought', 'image', 'tool', 'plan', 'activity'] as const;
export type AcpBlockKind = typeof ACP_BLOCK_KINDS[number];
export type AcpContent =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data?: string; omitted?: string }
  | { type: 'diff'; path: string; oldText?: string; newText: string }
  | { type: 'terminal'; terminalId: string };
export type AcpBlock = {
  seq: number;
  kind: AcpBlockKind;
  text?: string;
  role?: 'user' | 'assistant' | 'thought';
  mimeType?: string;
  data?: string;
  omitted?: string;
  toolCallId?: string;
  title?: string;
  toolKind?: string;
  status?: string;
  input?: string;
  output?: string;
  content?: AcpContent[];
  /** A permission request of this call: waiting for the phone, or refused and why. */
  permission?: 'pending' | 'denied';
  permissionReason?: 'rejected' | 'stopped' | 'ended' | 'unavailable';
  entries?: { content: string; status: string; priority?: string }[];
  update?: string;
  requestId?: string;
  truncated?: boolean;
};

const TEXT_MAX = 256 * 1024;
const JSON_MAX = 16 * 1024;
const IMAGE_MAX = 256 * 1024;
const record = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
// A field that still holds an envelope was not opened and is never shown.
const str = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.length <= max && !value.startsWith('e2e:v1:') ? value : undefined;
const seqOf = (value: unknown): number | undefined => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined;
const kinds = new Set<string>(ACP_BLOCK_KINDS);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/heic']);

function picture(value: Frame): { mimeType: string; data?: string; omitted?: string } | undefined {
  const mimeType = str(value.mimeType, 64);
  if (mimeType === undefined) return;
  const data = str(value.data, IMAGE_MAX);
  const usable = data !== undefined && BASE64.test(data) && IMAGE_TYPES.has(mimeType);
  const omitted = value.omitted === 'too_large' || value.omitted === 'unsupported' ? value.omitted : undefined;
  return { mimeType, ...(usable ? { data } : {}), ...(!usable ? { omitted: omitted ?? (data === undefined && value.data !== undefined ? 'too_large' : 'unsupported') } : {}) };
}

function content(value: unknown): AcpContent | undefined {
  if (!record(value)) return;
  if (value.type === 'text') { const text = str(value.text, TEXT_MAX); return text === undefined ? undefined : { type: 'text', text }; }
  if (value.type === 'image') { const image = picture(value); return image && { type: 'image', ...image }; }
  if (value.type === 'diff') {
    const path = str(value.path, 4096), newText = str(value.newText, JSON_MAX), oldText = str(value.oldText, JSON_MAX);
    return path === undefined || newText === undefined ? undefined : { type: 'diff', path, newText, ...(oldText !== undefined ? { oldText } : {}) };
  }
  if (value.type === 'terminal') { const terminalId = str(value.terminalId, 256); return terminalId === undefined ? undefined : { type: 'terminal', terminalId }; }
  return;
}

/** The block of one bridge record, or undefined when it breaks the contract. */
export function acpBlock(value: unknown): AcpBlock | undefined {
  if (!record(value)) return;
  const seq = seqOf(value.seq);
  const kind = typeof value.kind === 'string' && kinds.has(value.kind) ? value.kind as AcpBlockKind : undefined;
  if (seq === undefined || !kind) return;
  const out: AcpBlock = { seq, kind };
  if (value.truncated === true) out.truncated = true;
  if (kind === 'user' || kind === 'assistant' || kind === 'thought') {
    const text = str(value.text ?? '', TEXT_MAX);
    if (text === undefined) return;
    out.text = text;
    if (kind === 'user') { const requestId = str(value.requestId, 256); if (requestId) out.requestId = requestId; }
  } else if (kind === 'image') {
    const role = value.role === 'user' || value.role === 'assistant' || value.role === 'thought' ? value.role : 'assistant';
    const image = picture(value);
    if (!image) return;
    Object.assign(out, { role }, image);
  } else if (kind === 'tool') {
    const toolCallId = str(value.toolCallId, 256);
    if (!toolCallId) return;
    out.toolCallId = toolCallId;
    for (const [key, max] of [['title', 1024], ['toolKind', 64], ['status', 64], ['input', JSON_MAX], ['output', JSON_MAX]] as const) {
      const field = str(value[key], max);
      if (field !== undefined) out[key] = field;
    }
    if (Array.isArray(value.content)) out.content = value.content.slice(0, 32).map(content).filter((item): item is AcpContent => !!item);
    if (value.permission === 'denied' || value.permission === 'pending') out.permission = value.permission;
    if (value.permission === 'denied' && ['rejected', 'stopped', 'ended', 'unavailable'].includes(String(value.permissionReason)))
      out.permissionReason = value.permissionReason as AcpBlock['permissionReason'];
  } else if (kind === 'plan') {
    out.entries = (Array.isArray(value.entries) ? value.entries.slice(0, 64) : []).flatMap(entry => {
      if (!record(entry)) return [];
      const text = str(entry.content, 4096), status = str(entry.status, 32), priority = str(entry.priority, 32);
      return text === undefined || status === undefined ? [] : [{ content: text, status, ...(priority !== undefined ? { priority } : {}) }];
    });
  } else {
    const update = str(value.update, 64);
    if (!update) return;
    out.update = update;
  }
  return out;
}

/** The plain text of a block (search, copy and older readers). */
function plainText(block: AcpBlock): string {
  switch (block.kind) {
    case 'user': case 'assistant': case 'thought': return block.text ?? '';
    case 'image': return '[Image]';
    case 'tool': return [block.title, block.status].filter(Boolean).join(' · ') || 'Tool';
    case 'plan': return (block.entries ?? []).map(entry => `${entry.status}: ${entry.content}`).join('\n');
    default: return block.update ?? '';
  }
}
const roleOf = (block: AcpBlock): string => block.kind === 'image' ? block.role ?? 'assistant' : block.kind;
export const acpMessage = (block: AcpBlock): Message => ({ id: `acp:${block.seq}`, role: roleOf(block), text: plainText(block), acp: block });

/** Messages of one history page. Turns without a record keep their text. */
export function acpMessages(entries: unknown, start = 0): Message[] {
  if (!Array.isArray(entries)) return [];
  const out: Message[] = [];
  entries.forEach((entry, index) => {
    const block = record(entry) ? acpBlock(entry.acp) : undefined;
    if (block) {
      const message = acpMessage(block);
      const previous = out.findIndex(item => item.id === message.id);
      if (previous >= 0) out[previous] = message; else out.push(message);
      return;
    }
    const legacy = historyMessages(record(entry) ? [{ ...entry, index: start + index }] : []);
    out.push(...legacy.map(message => ({ ...message, role: ({ text: 'assistant', tool_call: 'tool' } as Record<string, string>)[message.role] ?? message.role })));
  });
  return out;
}

const lastSeq = (messages: Message[]): { seq: number; index: number } => {
  let seq = -1, index = -1;
  messages.forEach((message, at) => { if (message.acp && message.acp.seq > seq) { seq = message.acp.seq; index = at; } });
  return { seq, index };
};

export type AcpApplied = { messages: Message[]; gap: boolean };

/** Applies one live record to the paper. A record that does not continue the
 * paper is not painted (`gap`: read the newest window again). */
export function acpApply(messages: Message[], payload: Frame): AcpApplied {
  const acp = payload.acp;
  const last = lastSeq(messages);
  // A text append: `acp` names the record and where the chunk starts.
  if (record(acp) && Number.isSafeInteger(acp.offset)) {
    const seq = seqOf(acp.seq), offset = seqOf(acp.offset);
    const kind = acp.kind === 'assistant' || acp.kind === 'thought' ? acp.kind : undefined;
    const chunk = str(payload.text, TEXT_MAX);
    if (seq === undefined || offset === undefined || !kind || chunk === undefined) return { messages, gap: true };
    const at = messages.findIndex(message => message.acp?.seq === seq);
    if (at < 0) {
      if (seq !== last.seq + 1 || offset !== 0) return { messages, gap: true };
      return { messages: insert(messages, acpMessage({ seq, kind, text: chunk }), last.index), gap: false };
    }
    const current = messages[at].acp!;
    if (current.kind !== kind) return { messages, gap: true };
    const text = current.text ?? '';
    // A repeated chunk is already on the paper; an overlapping one adds the rest.
    if (offset + chunk.length <= text.length && text.slice(offset, offset + chunk.length) === chunk) return { messages, gap: false };
    if (offset > text.length || text.slice(offset) !== chunk.slice(0, text.length - offset)) return { messages, gap: true };
    const next = [...messages];
    next[at] = acpMessage({ ...current, text: text.slice(0, offset) + chunk });
    return { messages: next, gap: false };
  }
  const block = acpBlock(acp);
  if (!block) return { messages, gap: true };
  const message = acpMessage(block);
  const at = messages.findIndex(item => item.acp?.seq === block.seq);
  if (at >= 0) {
    // The same position again: a tool update, or a repeat. Never a second row.
    if (messages[at].acp!.kind !== block.kind) return { messages, gap: true };
    const next = [...messages]; next[at] = message;
    return { messages: next, gap: false };
  }
  if (block.seq !== last.seq + 1) return { messages, gap: true };
  // The person's own message now in the conversation replaces their bubble.
  const own = block.requestId ? messages.findIndex(item => item.id === block.requestId && (item as Message & { local?: boolean }).local) : -1;
  if (own >= 0) { const next = [...messages]; next[own] = message; return { messages: next, gap: false }; }
  return { messages: insert(messages, message, last.index), gap: false };
}

/** After the newest record, before the person's bubbles still on their way. */
function insert(messages: Message[], message: Message, after: number): Message[] {
  const next = [...messages];
  let at = after >= 0 ? after + 1 : next.length;
  if (after < 0) { const local = next.findIndex(item => (item as Message & { local?: boolean }).local); if (local >= 0) at = local; }
  next.splice(at, 0, message);
  return next;
}

/** The answer to the app's `readFile` for an ACP conversation. */
export function acpFileResult(payload: Frame): { requestId: string; title: string; text?: string; family?: string; truncated?: boolean; error?: string } | undefined {
  const requestId = str(payload.requestId, 256);
  if (!requestId) return;
  const title = str(payload.title, 1024) ?? '';
  const error = str(payload.error, 100);
  const text = str(payload.text, 512 * 1024);
  if (error || text === undefined) return { requestId, title, error: error || 'unavailable' };
  const family = str(payload.family, 32) ?? 'text';
  return { requestId, title, text, family, truncated: payload.truncated === true };
}

/** One per conversation. Records keep their positions; frames without a
 * record (activity, receipts' text events, an older bridge) keep the text
 * projection shared with Grok. */
export class AcpProjection {
  private items: Message[] = [];
  private legacy = new GrokProjection();
  private hole = false;
  get messages(): Message[] { return this.items; }
  get activity(): GrokActivity { return this.legacy.activity; }
  get historyError(): string { return this.legacy.historyError; }
  get needsMediaRefresh(): boolean { return this.legacy.needsMediaRefresh; }
  /** True once after a record did not continue the paper. */
  takeGap(): boolean { const hole = this.hole; this.hole = false; return hole; }
  /** The newest turn's errors: computer events only, never in the agent's
   * history. Record positions do not identify the failed turn (an agent can
   * keep two unanswered prompts as one record), so an error stays last while
   * the history still ends with an unanswered prompt and leaves once the
   * agent answers. */
  private errors: Message[] = [];
  adoptHistory(messages: Message[], source?: unknown): void {
    if ([...messages].reverse().find(row => row.role !== 'error')?.role !== 'user') this.errors = [];
    const items = this.errors.length ? [...messages.filter(row => !this.errors.includes(row)), ...this.errors] : messages;
    this.items = items;
    this.legacy.adoptHistory(items, source);
  }
  resetStream(): void { this.legacy.resetStream(); }
  apply(input: unknown): boolean {
    const frame = record(input) ? input : undefined;
    const payload = frame && record(frame.payload) ? frame.payload : undefined;
    if (frame?.type === 'gb_event' && payload && payload.acp !== undefined) {
      const applied = acpApply(this.items, payload);
      this.items = applied.messages;
      this.legacy.adoptHistory(this.items);
      this.legacy.resetStream();
      if (applied.gap) this.hole = true;
      return true;
    }
    if (frame?.type === 'gb_event' && frame.kind === 'acp_record') return true;
    this.legacy.adoptHistory(this.items);
    const before = new Set(this.items.map(row => row.id));
    const handled = this.legacy.apply(input);
    this.items = this.legacy.messages;
    for (const row of this.items) if (row.role === 'error' && !before.has(row.id)) this.errors = [...this.errors, row].slice(-5);
    return handled;
  }
}
