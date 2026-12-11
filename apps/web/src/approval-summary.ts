/**
 * What an approval asks, as a few readable lines instead of the raw request.
 *
 * Every engine sends its own shape: Claude Code a tool name and its input
 * (or, from its terminal, a title and a text detail), Codex an app-server
 * request (`command`, `cwd`, `reason`, …), and the ACP agents (Cursor, Grok,
 * Kimi, OpenCode, Pi) an ACP `toolCall` (`title`, `kind`, `rawInput`,
 * `locations`, `content` with diffs). This module picks the parts a person
 * needs to decide — the command, the files, what an edit changes, the reason —
 * and leaves the rest to the card's collapsed details.
 */
export type ApprovalFieldKind = 'command' | 'file' | 'change' | 'text';
export type ApprovalField = { kind: ApprovalFieldKind; label: string; value: string; detail?: string };

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
const text = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
const FIELD_LIMIT = 8;
const VALUE_LIMIT = 4000;
const EXCERPT_LINES = 12;
const clip = (value: string, limit = VALUE_LIMIT) => value.length > limit ? `${value.slice(0, limit)}…` : value;
const basename = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
const lines = (value: string) => value === '' ? [] : value.split(/\r\n|\r|\n/);

/** A command as one line: a string as is, an argv array joined. */
function commandText(value: unknown): string {
  if (Array.isArray(value)) return value.filter(part => typeof part === 'string').join(' ').trim();
  return text(value);
}

/** The changed region of an edit: lines added and removed and a short excerpt. */
export function changeSummary(oldText: string, newText: string): { additions: number; deletions: number; excerpt: string } {
  const before = lines(oldText), after = lines(newText);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endBefore = before.length, endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) { endBefore--; endAfter--; }
  const removed = before.slice(start, endBefore), added = after.slice(start, endAfter);
  const excerpt = [...removed.map(line => `- ${line}`), ...added.map(line => `+ ${line}`)];
  const shown = excerpt.slice(0, EXCERPT_LINES);
  if (excerpt.length > shown.length) shown.push(`… ${excerpt.length - shown.length}`);
  return { additions: added.length, deletions: removed.length, excerpt: clip(shown.join('\n')) };
}

class Fields {
  readonly items: ApprovalField[] = [];
  private files = new Set<string>();
  add(kind: ApprovalFieldKind, label: string, value: string, detail?: string): void {
    if (!value || this.items.length >= FIELD_LIMIT) return;
    if (this.items.some(item => item.kind === kind && item.value === value && item.detail === detail)) return;
    this.items.push({ kind, label, value: clip(value), ...(detail ? { detail: clip(detail, 1024) } : {}) });
  }
  /** A file by its name, with the full path underneath. */
  file(path: string, label = '文件'): void {
    if (!path || this.files.has(path)) return;
    this.files.add(path);
    this.add('file', label, basename(path), path === basename(path) ? undefined : path);
  }
  change(path: string, oldText: string, newText: string): void {
    const summary = changeSummary(oldText, newText);
    if (path) this.files.add(path);
    this.add('change', `${path ? basename(path) : '改动'}  +${summary.additions} −${summary.deletions}`, summary.excerpt || ' ', path || undefined);
  }
}

const PATH_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'target_file', 'targetFile', 'target_directory'];
/** Common tool inputs: command, files, edits, URLs, search patterns. */
function inputFields(fields: Fields, input: RecordValue): void {
  const command = commandText(input.command) || commandText(input.cmd);
  if (command) fields.add('command', '命令', command);
  const description = text(input.description);
  const path = PATH_KEYS.map(key => text(input[key])).find(Boolean) ?? '';
  if (typeof input.old_string === 'string' || typeof input.new_string === 'string') {
    fields.change(path, typeof input.old_string === 'string' ? input.old_string : '', typeof input.new_string === 'string' ? input.new_string : '');
  } else if (Array.isArray(input.edits)) {
    for (const edit of input.edits.slice(0, 4)) {
      const value = record(edit);
      if (value) fields.change(path, typeof value.old_string === 'string' ? value.old_string : '', typeof value.new_string === 'string' ? value.new_string : '');
    }
  } else if (typeof input.content === 'string' || typeof input.contents === 'string') {
    fields.change(path, '', String(input.content ?? input.contents));
  } else if (path) fields.file(path);
  if (command && description) fields.add('text', '说明', description);
  const cwd = text(input.cwd) || text(input.workdir);
  if (cwd) fields.file(cwd, '目录');
  for (const [key, label] of [['url', '网址'], ['pattern', '搜索'], ['query', '搜索'], ['prompt', '说明']] as const) {
    const value = text(input[key]);
    if (value) fields.add('text', label, value);
  }
  if (!command && description) fields.add('text', '说明', description);
}

/** An ACP `toolCall`: its input, the files it names, and its diffs. */
function toolCallFields(fields: Fields, toolCall: RecordValue): void {
  const content = Array.isArray(toolCall.content) ? toolCall.content : [];
  // Diffs first: a file shown with its change is not listed again.
  for (const item of content.slice(0, 8)) {
    const value = record(item);
    if (!value) continue;
    if (value.type === 'diff') fields.change(text(value.path), typeof value.oldText === 'string' ? value.oldText : '', typeof value.newText === 'string' ? value.newText : '');
    else if (value.type === 'content') {
      const inner = record(value.content);
      if (inner?.type === 'text') fields.add('text', '说明', text(inner.text));
    }
  }
  const input = record(toolCall.rawInput);
  if (input) inputFields(fields, input);
  const locations = Array.isArray(toolCall.locations) ? toolCall.locations : [];
  for (const location of locations.slice(0, 6)) fields.file(text(record(location)?.path));
}

/** Codex app-server approval requests. */
function codexFields(fields: Fields, params: RecordValue): void {
  inputFields(fields, params);
  const reason = text(params.reason);
  if (reason) fields.add('text', '原因', reason);
  const root = text(params.grantRoot);
  if (root) fields.file(root, '授权目录');
  const changes = record(params.changes) ?? record(params.fileChanges);
  if (changes) for (const [path, change] of Object.entries(changes).slice(0, 6)) {
    const value = record(change);
    const diff = text(value?.unified_diff) || text(value?.diff);
    if (diff) {
      const diffLines = lines(diff).filter(line => /^[+-]/.test(line) && !/^(\+\+\+|---)/.test(line));
      const additions = diffLines.filter(line => line.startsWith('+')).length;
      fields.add('change', `${basename(path)}  +${additions} −${diffLines.length - additions}`,
        clip(diffLines.slice(0, EXCERPT_LINES).join('\n')) || ' ', path);
    } else if (typeof value?.content === 'string') fields.change(path, '', value.content);
    else fields.file(path);
  }
  const permissions = record(params.permissions);
  if (permissions) for (const [key, value] of Object.entries(permissions).slice(0, 6)) {
    const shown = Array.isArray(value) ? value.filter(item => typeof item === 'string').join('\n') : typeof value === 'string' || typeof value === 'boolean' ? String(value) : '';
    fields.add('text', key, shown);
  }
  for (const question of Array.isArray(params.questions) ? params.questions.slice(0, 4) : []) {
    const value = record(question);
    fields.add('text', text(value?.header) || '问题', text(value?.question));
  }
}

export type ApprovalSource =
  | { kind: 'claude'; toolName?: string; input?: unknown }
  | { kind: 'terminal'; detail?: unknown }
  | { kind: 'codex'; params?: unknown }
  | { kind: 'acp'; toolCall?: unknown }
  | { kind: 'cursor'; detail?: unknown };

/** The readable lines of one approval (empty: nothing recognisable). */
export function approvalFields(source: ApprovalSource): ApprovalField[] {
  const fields = new Fields();
  if (source.kind === 'terminal') {
    // Claude Code's own terminal dialog: its text, line breaks kept.
    if (typeof source.detail === 'string') fields.add('text', '', source.detail.trim());
    return fields.items;
  }
  if (source.kind === 'claude') {
    const input = record(source.input);
    if (input) {
      inputFields(fields, input);
      for (const question of Array.isArray(input.questions) ? input.questions.slice(0, 4) : []) {
        const value = record(question);
        fields.add('text', text(value?.header) || '问题', text(value?.question));
      }
    }
    return fields.items;
  }
  if (source.kind === 'codex') {
    const params = record(source.params);
    if (params) codexFields(fields, params);
    return fields.items;
  }
  if (source.kind === 'cursor') {
    const detail = record(source.detail);
    const toolCall = record(detail?.toolCall);
    if (toolCall) toolCallFields(fields, toolCall);
    const plan = text(detail?.plan) || text(detail?.description) || text(detail?.content);
    if (plan) fields.add('text', '计划', plan);
    for (const question of Array.isArray(detail?.questions) ? detail.questions.slice(0, 4) : []) {
      const value = record(question);
      fields.add('text', '问题', text(value?.question) || text(value?.prompt) || text(value?.title) || text(value?.text));
    }
    return fields.items;
  }
  const toolCall = record(source.toolCall);
  if (toolCall) toolCallFields(fields, toolCall);
  return fields.items;
}
