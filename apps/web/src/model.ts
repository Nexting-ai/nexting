import type { Frame } from './crypto.js';
import type { CCBlock } from './cc-transcript.js';
import type { CodexBlock } from './codex-transcript.js';
import type { AcpBlock } from './acp-transcript.js';
import type { CursorBlock } from './cursor-transcript.js';

export type Media = { url?: string; thumbUrl?: string; filename?: string; mimeType?: string; encrypted?: boolean; e2eSessionId?: string };
/** `block` / `codex` / `cursor`: the structured Claude Code, Codex or Cursor
 * record behind this message (cc-transcript.ts, codex-transcript.ts,
 * cursor-transcript.ts). `acp`: an ACP agent's record (acp-transcript.ts). */
export type Message = { id: string; role: string; text: string; state?: string; media?: Media[]; at?: number; block?: CCBlock; codex?: CodexBlock; acp?: AcpBlock; cursor?: CursorBlock };
/** Milliseconds since the epoch from a native history timestamp, if it has one. */
export function messageTime(record: Frame): number | undefined {
  for (const value of [record.timestamp, record.createdAt, record.ts]) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
    if (typeof value === 'string' && value) { const parsed = Date.parse(value); if (Number.isFinite(parsed)) return parsed; }
  }
  return undefined;
}
export function messageText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(messageText).filter(Boolean).join('\n');
  if (value && typeof value === 'object') {
    const record = value as Frame;
    return messageText(record.text ?? record.content ?? record.message ?? record.summary ?? '');
  }
  return '';
}
export function historyMessages(entries: unknown): Message[] {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry, index) => {
    if (!entry || typeof entry !== 'object') return [];
    const record = entry as Frame;
    const kind = String(record.role ?? record.kind ?? record.type ?? 'assistant');
    const role = kind === 'user_text' ? 'user' : kind;
    const text = messageText(record.text ?? record.content ?? record.message) || (record.name ? `${String(record.name)}\n${String(record.inputJson ?? '')}`.trim() : '');
    const source = record.media;
    const media = (Array.isArray(source) ? source : source && typeof source === 'object' ? (Array.isArray((source as Frame).attachments) ? (source as Frame).attachments : [source]) : []) as Media[];
    if (!text && !media.length) return [];
    const at = messageTime(record);
    return [{ id: String(record.id ?? record.uuid ?? `history:${record.index ?? index}`), role, text, ...(media.length ? { media } : {}), ...(at === undefined ? {} : { at }) }];
  });
}
/** Receipt transitions are monotonic. Relay acceptance is never execution. */
export function receiptState(previous: string, payload: Frame): string {
  if (payload.ok === false && (payload.error === 'turn_ack_timeout' || payload.state === 'unknown')) return previous === 'completed' ? previous : 'unknown';
  if (payload.ok === false) return 'refused';
  if (payload.ok === true) return previous === 'completed' ? previous : 'received';
  return previous;
}
export function markUnknown(messages: Message[]): Message[] {
  return messages.map(message => message.state === 'sending' || message.state === 'received'
    ? { ...message, state: 'unknown' } : message);
}
