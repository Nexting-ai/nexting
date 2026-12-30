import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = file => readFile(new URL('../../' + file, import.meta.url), 'utf8');

test('Codex and Claude Code start with the same unconditional public instructions', async () => {
  const codex = await read('AGENTS.md');
  const claude = await read('.claude/rules/software-development.md');
  assert.match(codex, /^# Nexting software development\n/);
  assert.equal(claude, codex);
  const receipt = JSON.parse(await read('.github/export/EXPORT.json'));
  for (const file of ['AGENTS.md', '.claude/rules/software-development.md']) {
    assert.ok(receipt.files.some(({ target }) => target === file), file);
  }
});

test('public guidance resolves in a standalone checkout', async () => {
  const guide = await read('AGENTS.md');
  for (const path of ['CONTRIBUTING.md', 'docs/concepts/open-vs-closed.md',
    'docs/zh/open-vs-closed.md', 'devices/AGENTS.md', 'NOTICE.md', 'SECURITY.md',
    'docs/maintainers/release-and-export.md']) {
    assert.ok(guide.includes('`' + path + '`'), path);
    assert.ok((await read(path)).trim(), path);
  }
});
