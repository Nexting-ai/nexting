import type { Frame } from './crypto.js';
import { messageText, type Message } from './model.js';

const record = (value: unknown): Frame | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Frame : undefined;
const text = (value: unknown): string => typeof value === 'string' ? value : '';
const identifier = (value: unknown): string => typeof value === 'string' && value.trim() && value.length <= 512 ? value : '';

export type CursorContent = Message & { replace: boolean; chunk: boolean };

/** Accept the protected native event or its outer cursor_event frame. An empty
 * id denotes an ACP live chunk; callers assign that chunk to the active turn. */
export function cursorContent(input: unknown): CursorContent | undefined {
  const outer = record(input); if (!outer) return;
  const event = outer.type === 'cursor_event' ? record(outer.payload) : outer;
  if (!event || (event.kind !== undefined && event.kind !== 'content')) return;
  const block = record(event.block); if (!block) return;
  const update = text(block.sessionUpdate);
  const id = identifier(block.id) || identifier(block.toolCallId);
  const tool = update === 'tool_call' || update === 'tool_call_update';
  const role = update === 'user_message_chunk' ? 'user' : update === 'agent_thought_chunk' ? 'thought' : tool ? 'tool' : 'assistant';
  if (!tool && !['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk'].includes(update)) return;
  const content = record(block.content);
  let body = messageText(block.content);
  if (!body && content?.type === 'image') body = `[Image${text(content.filename) ? `: ${text(content.filename)}` : ''}]`;
  if (tool) {
    const title = text(block.title) || text(block.name);
    const details = body || (block.input !== undefined || block.rawInput !== undefined ? JSON.stringify(block.input ?? block.rawInput, null, 2) : '');
    body = [title, details, text(block.status)].filter(Boolean).join('\n');
  }
  if (!body) return;
  return { id, role, text: body, replace: block.replace === true || block.historical === true || block.mediaUpdate === true || tool,
    chunk: !tool && block.replace !== true && block.historical !== true && block.mediaUpdate !== true };
}

/** Materialize a history/reconcile event array. Native stable IDs replace a
 * bubble only when explicitly marked; ACP chunks append in arrival order. */
export function cursorMessages(events: unknown): Message[] {
  if (!Array.isArray(events)) return [];
  const result: Message[] = [];
  let anonymous: { id: string; role: string } | undefined;
  for (const [index, event] of events.entries()) {
    const projected = cursorContent(event);
    if (!projected) { anonymous = undefined; continue; }
    let id = projected.id;
    if (!id) {
      const raw = record(event); const payload = raw?.type === 'cursor_event' ? record(raw.payload) : raw;
      id = projected.chunk && anonymous?.role === projected.role ? anonymous.id : `cursor-history:${identifier(payload?.historyEventId) || index}`;
      anonymous = { id, role: projected.role };
    } else anonymous = undefined;
    const previous = result.find(item => item.id === id);
    if (previous) {
      previous.role = projected.role;
      previous.text = projected.replace ? projected.text : previous.text + projected.text;
    } else result.push({ id, role: projected.role, text: projected.text });
  }
  return result;
}

export type CursorOption = { id: string; label: string; kind?: string };
export type CursorQuestion = { id: string; label: string; options: CursorOption[] };
export type CursorControl = {
  kind: 'permission' | 'question' | 'plan'; sessionId: string; requestId: string; capabilityRevision: string;
  title: string; detail: Frame; options: CursorOption[]; questions: CursorQuestion[];
};

function options(value: unknown): CursorOption[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap(item => {
    const option = record(item); if (!option) return [];
    const id = identifier(option.optionId) || identifier(option.id);
    if (!id || seen.has(id)) return [];
    seen.add(id);
    return [{ id, label: text(option.name) || text(option.label) || text(option.text) || id,
      ...(typeof option.kind === 'string' ? { kind: option.kind } : {}) }];
  });
}

/** Retain the native request and offered option IDs. The capability revision
 * is routing evidence and must come from the frame/session, never a default. */
export function cursorControl(input: unknown, fallbackCapabilityRevision = ''): CursorControl | undefined {
  const frame = record(input); if (!frame) return;
  const event = frame.type === 'cursor_event' ? record(frame.payload) : frame;
  if (!event) return;
  const kind = event.kind ?? frame.kind;
  if (kind !== 'permission' && kind !== 'question' && kind !== 'plan') return;
  const requestId = identifier(event.requestId) || identifier(frame.requestId);
  const sessionId = identifier(frame.sessionId) || identifier(event.sessionId);
  const capabilityRevision = identifier(frame.capabilityRevision) || identifier(event.capabilityRevision) || identifier(fallbackCapabilityRevision);
  if (!sessionId || !requestId || !capabilityRevision) return;
  const detail = record(event.payload) ?? {};
  const tool = record(detail.toolCall);
  const seen = new Set<string>();
  const questions = Array.isArray(detail.questions) ? detail.questions.flatMap(value => {
    const question = record(value); if (!question) return [];
    const id = identifier(question.questionId) || identifier(question.id);
    if (!id || seen.has(id)) return [];
    seen.add(id);
    return [{ id, label: text(question.question) || text(question.prompt) || text(question.title) || text(question.text) || id,
      options: options(question.options) }];
  }) : [];
  return { kind, sessionId, requestId, capabilityRevision, detail,
    title: text(detail.title) || text(tool?.title) || text(tool?.name) || (kind === 'question' ? 'Choose an answer' : kind === 'plan' ? 'Review the plan' : 'Review permission'),
    options: options(detail.options), questions };
}

export type CursorControlAction = { cancel: true } | { optionId: string } | { answers: Record<string, string[]> } | { accepted: boolean };
/** The answer in the computer bridge's request contract (cursor-adapter
 * `normalizeResponse`, the same shape production phones send); the bridge
 * turns it into the native ACP outcome. */
export function cursorControlResult(control: CursorControl, action: CursorControlAction): Frame {
  if ('cancel' in action) return control.kind === 'permission' ? { cancelled: true } : { decision: 'abort' };
  if (control.kind === 'permission' && 'optionId' in action && control.options.some(option => option.id === action.optionId)) {
    return { optionId: action.optionId };
  }
  if (control.kind === 'plan' && 'accepted' in action) return { decision: action.accepted ? 'approved' : 'denied' };
  if (control.kind === 'question' && 'answers' in action) {
    const questionIds = new Set(control.questions.map(question => question.id));
    if (Object.keys(action.answers).some(id => !questionIds.has(id))) throw new Error('Unknown Cursor question');
    const answers: Record<string, string[]> = {};
    for (const question of control.questions) {
      const selected = action.answers[question.id];
      if (!Array.isArray(selected) || !selected.length || selected.some(id => !question.options.some(option => option.id === id))) throw new Error('Choose an offered Cursor answer');
      answers[question.id] = [...new Set(selected)];
    }
    if (!Object.keys(answers).length) throw new Error('No supported Cursor questions');
    return { decision: 'approved', answers };
  }
  throw new Error('Choose an offered Cursor response');
}
