import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvalFields, changeSummary } from '../src/approval-summary.js';

const kinds = (fields: ReturnType<typeof approvalFields>) => fields.map(field => [field.kind, field.label, field.value, field.detail]);

test('an edit shows only its changed lines and their counts', () => {
  const before = '// header\nexport const MAX_RETRIES = 5;\nexport function retries() {}\n';
  const after = '// header\nexport const MAX_RETRIES = 6;\nexport function retries() {}\n';
  assert.deepEqual(changeSummary(before, after), { additions: 1, deletions: 1, excerpt: '- export const MAX_RETRIES = 5;\n+ export const MAX_RETRIES = 6;' });
  const long = Array.from({ length: 30 }, (_, index) => `line ${index}`).join('\n');
  const summary = changeSummary('', long);
  assert.equal(summary.additions, 30);
  assert.equal(summary.excerpt.split('\n').length, 13, 'twelve lines and a remainder count');
  assert.match(summary.excerpt, /… 18$/);
});

test('ACP permission (Cursor, Grok, Kimi, OpenCode, Pi): command, files and diffs as the agent sent them', () => {
  // Shapes from a real Cursor ACP session (title/kind/rawInput/locations/content).
  assert.deepEqual(kinds(approvalFields({ kind: 'acp', toolCall: { toolCallId: 't1', title: '`ls`', kind: 'execute', rawInput: { command: 'ls' } } })),
    [['command', '命令', 'ls', undefined]]);
  assert.deepEqual(kinds(approvalFields({ kind: 'acp', toolCall: { title: 'Edit `/p/config.js`', kind: 'edit', rawInput: { path: '/p/config.js' },
    locations: [{ path: '/p/config.js' }],
    content: [{ type: 'diff', path: '/p/config.js', oldText: 'a\nMAX = 5\nb', newText: 'a\nMAX = 6\nb' }] } })),
    [['change', 'config.js  +1 −1', '- MAX = 5\n+ MAX = 6', '/p/config.js']], 'the file with its change, listed once');
  assert.deepEqual(kinds(approvalFields({ kind: 'acp', toolCall: { title: 'Edit', kind: 'edit',
    content: [{ type: 'diff', path: '/p/config.js', oldText: 'a\nMAX = 5\nb', newText: 'a\nMAX = 6\nb' }], locations: [{ path: '/p/config.js' }] } })),
    [['change', 'config.js  +1 −1', '- MAX = 5\n+ MAX = 6', '/p/config.js']], 'a file shown with its change is not listed twice');
  assert.deepEqual(kinds(approvalFields({ kind: 'acp', toolCall: { title: 'Run rm -rf build', kind: 'execute', rawInput: { command: 'rm -rf build' }, locations: [{ path: '/project/build' }] } })),
    [['command', '命令', 'rm -rf build', undefined], ['file', '文件', 'build', '/project/build']]);
  assert.deepEqual(kinds(approvalFields({ kind: 'acp', toolCall: { title: 'Fetch', content: [{ type: 'content', content: { type: 'text', text: 'Download the release notes' } }] } })),
    [['text', '说明', 'Download the release notes', undefined]]);
  assert.deepEqual(approvalFields({ kind: 'acp', toolCall: { title: 'Think' } }), [], 'nothing recognisable: the card keeps its title');
});

test('Cursor controls read the ACP tool call, plans and questions', () => {
  assert.deepEqual(kinds(approvalFields({ kind: 'cursor', detail: { toolCall: { title: 'Terminal', kind: 'execute', rawInput: { command: 'npm test' } }, options: [] } })),
    [['command', '命令', 'npm test', undefined]]);
  assert.deepEqual(kinds(approvalFields({ kind: 'cursor', detail: { plan: 'Rename the helper and update callers.' } })),
    [['text', '计划', 'Rename the helper and update callers.', undefined]]);
  assert.deepEqual(kinds(approvalFields({ kind: 'cursor', detail: { questions: [{ id: 'q', question: 'Which branch?' }] } })),
    [['text', '问题', 'Which branch?', undefined]]);
});

test('Claude Code tools: Bash, Edit, MultiEdit, Write, Read, WebFetch', () => {
  assert.deepEqual(kinds(approvalFields({ kind: 'claude', toolName: 'Bash', input: { command: 'npm test -- --watch=false', description: 'Run the tests' } })),
    [['command', '命令', 'npm test -- --watch=false', undefined], ['text', '说明', 'Run the tests', undefined]]);
  assert.deepEqual(kinds(approvalFields({ kind: 'claude', toolName: 'Edit', input: { file_path: '/p/a.ts', old_string: 'x = 1', new_string: 'x = 2\ny = 3' } })),
    [['change', 'a.ts  +2 −1', '- x = 1\n+ x = 2\n+ y = 3', '/p/a.ts']]);
  assert.equal(approvalFields({ kind: 'claude', toolName: 'MultiEdit', input: { file_path: '/p/a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] } }).length, 2);
  assert.deepEqual(kinds(approvalFields({ kind: 'claude', toolName: 'Write', input: { file_path: '/p/new.md', content: '# Title\nBody' } })),
    [['change', 'new.md  +2 −0', '+ # Title\n+ Body', '/p/new.md']]);
  assert.deepEqual(kinds(approvalFields({ kind: 'claude', toolName: 'Read', input: { file_path: '/p/b.ts' } })), [['file', '文件', 'b.ts', '/p/b.ts']]);
  assert.deepEqual(kinds(approvalFields({ kind: 'claude', toolName: 'WebFetch', input: { url: 'https://example.com', prompt: 'Summarise' } })),
    [['text', '网址', 'https://example.com', undefined], ['text', '说明', 'Summarise', undefined]]);
});

test("Claude Code's terminal dialog keeps its own text; Codex shows command, folder and reason", () => {
  assert.deepEqual(kinds(approvalFields({ kind: 'terminal', detail: 'Bash command\n\n  rm -rf dist\n  Remove build output' })),
    [['text', '', 'Bash command\n\n  rm -rf dist\n  Remove build output', undefined]]);
  assert.deepEqual(approvalFields({ kind: 'terminal', detail: [{ label: 'Yes' }] }), []);
  assert.deepEqual(kinds(approvalFields({ kind: 'codex', params: { threadId: 't', itemId: 'i', command: 'cargo test', cwd: '/repo/app', reason: 'Run the tests' } })),
    [['command', '命令', 'cargo test', undefined], ['file', '目录', 'app', '/repo/app'], ['text', '原因', 'Run the tests', undefined]]);
  assert.deepEqual(kinds(approvalFields({ kind: 'codex', params: { command: ['git', 'push'] } })), [['command', '命令', 'git push', undefined]]);
  assert.deepEqual(kinds(approvalFields({ kind: 'codex', params: { reason: 'Write outside the workspace', grantRoot: '/tmp/out' } })),
    [['text', '原因', 'Write outside the workspace', undefined], ['file', '授权目录', 'out', '/tmp/out']]);
});

test('lines stay bounded and never carry nested objects', () => {
  const huge = 'x'.repeat(10_000);
  const [field] = approvalFields({ kind: 'claude', input: { command: huge } });
  assert.ok(field.value.length <= 4001);
  const many = approvalFields({ kind: 'acp', toolCall: { locations: Array.from({ length: 20 }, (_, index) => ({ path: `/p/f${index}` })) } });
  assert.ok(many.length <= 8);
  assert.deepEqual(approvalFields({ kind: 'claude', input: { nested: { command: 'hidden' } } }), []);
});
