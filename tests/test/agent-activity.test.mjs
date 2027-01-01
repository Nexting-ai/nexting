import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('Swift activity labels match the shared fixtures, stay bounded and keep failures visible', { skip: process.platform !== 'darwin' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'activity-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const check = join(dir, 'check');
  execFileSync('swiftc', ['shared/AgentActivityPresentation.swift', 'tests/test/swift/main.swift', '-o', check], { cwd: root });
  assert.match(execFileSync(check, [join(root, 'shared/agent-activity-fixtures.json')], { encoding: 'utf8' }), /checks passed/);
});
