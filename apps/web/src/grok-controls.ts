import type { Frame } from './crypto.js';

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const details = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
const key = (sessionId: string, promptId: string): string => JSON.stringify([sessionId, promptId]);

/** Connection-scoped authenticated details, independent of the asynchronous
 * directory projection. Null entries fence resolved requests against replay. */
export class GrokControls {
  private known = new Map<string, Frame | null>();
  constructor(private readonly limit = 4096) {}
  clear(): void { this.known.clear(); }
  private put(identity: string, value: Frame | null): void {
    if (!this.known.has(identity) && this.known.size >= this.limit) throw new Error('Too many permission requests. Reconnect to synchronize Grok.');
    this.known.set(identity, value);
  }
  remember(frame: Frame): Frame | undefined {
    if (!nonempty(frame.sessionId) || !nonempty(frame.promptId)) throw new Error('Grok permission identity is missing');
    const identity = key(frame.sessionId, frame.promptId);
    if (this.known.get(identity) === null) return;
    const available = details(frame.payload);
    const saved = structuredClone({ ...frame, detailsUnavailable: !available,
      ...(!available ? { payload: { message: 'The request details have not arrived. Review the request on your computer before allowing it.' } } : {}) });
    this.put(identity, saved); return saved;
  }
  resolve(sessionId: string, promptId: string): void { this.put(key(sessionId, promptId), null); }
  snapshot(sessionId: string, promptId: string, title: unknown): Frame | undefined {
    const cached = this.known.get(key(sessionId, promptId));
    if (cached === null) return;
    return cached ?? { type: 'gb_control_request', sessionId, promptId,
      title: typeof title === 'string' ? title : 'Grok is waiting for permission', detailsUnavailable: true,
      payload: { message: 'The request details have not arrived. Review the request on your computer before allowing it.' } };
  }
}

/** Never translate the once-only UI action into native allow_always, and never
 * infer authorization from a label or an unqualified boolean-only legacy card. */
export function grokOnceOption(frame: Frame, allow: boolean): string | undefined {
  if (frame.detailsUnavailable || !details(frame.payload) || !Array.isArray(frame.payload.options)) return;
  const options = frame.payload.options.filter(details);
  const selected = options.find(option => option.kind === (allow ? 'allow_once' : 'reject_once') && nonempty(option.optionId));
  if (!selected || options.filter(option => option.optionId === selected.optionId).length !== 1) return;
  return selected.optionId as string;
}

/** An ACP agent's (Kimi Code, OpenCode, ...) permission request as the phone
 * offers it: each option the agent named, approvals first as production's
 * card orders them, scoped (always) choices after the one-time ones. A
 * request whose details have not arrived offers only a refusal. */
export type AcpPermissionChoice = { label: string; allow: boolean; optionId?: string };
const ACP_LABELS: Record<string, string> = { allow_once: '仅允许这一次', reject_once: '拒绝', allow_always: '始终允许', reject_always: '始终拒绝' };
export function acpPermissionChoices(frame: Frame): AcpPermissionChoice[] {
  const deny: AcpPermissionChoice = { label: '拒绝', allow: false };
  if (frame.detailsUnavailable || !details(frame.payload) || !Array.isArray(frame.payload.options)) return [deny];
  const options = frame.payload.options.filter(details).filter(option => nonempty(option.optionId) && Object.hasOwn(ACP_LABELS, String(option.kind)));
  if (new Set(options.map(option => option.optionId)).size !== options.length) return [deny];
  const scoped = (option: Frame) => String(option.kind).endsWith('_always');
  const choices = [...options.filter(option => !scoped(option)), ...options.filter(scoped)].map(option => ({
    label: ACP_LABELS[String(option.kind)]!, allow: String(option.kind).startsWith('allow'), optionId: option.optionId as string }));
  // Refusing is always possible: without a reject option the agent gets `cancelled`.
  return choices.some(choice => !choice.allow) ? choices : [...choices, deny];
}
/** What the card shows: the tool's name and its input (or content), as
 * production's ACP approval card does. */
export function acpPermissionSummary(frame: Frame): { title: string; detail: unknown } {
  const tool = details(frame.payload) && details(frame.payload.toolCall) ? frame.payload.toolCall : {};
  const title = nonempty(tool.title) ? tool.title : nonempty(frame.title) ? frame.title : '工具审批';
  if (frame.detailsUnavailable) return { title, detail: frame.payload };
  const input = tool.rawInput ?? tool.content;
  const files = Array.isArray(tool.locations) ? tool.locations.filter(details).map(location => location.path).filter(nonempty) : [];
  const detail = input !== undefined ? (files.length && details(input) ? { ...input, files } : input) : files.length ? { files } : { tool: tool.kind ?? title };
  return { title, detail };
}
