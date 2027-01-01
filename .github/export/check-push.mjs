#!/usr/bin/env node
// Use a trusted copy of this directory for the local hook. Do not execute a
// script from the branch being pushed, or print messages, paths or addresses.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { containsPrivateLabel, scanGitHistory, scanGitMetadata } from './export-gate.mjs';

const root = process.cwd();
process.env.GIT_NO_REPLACE_OBJECTS = '1';
process.env.GIT_TERMINAL_PROMPT = '0';
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const zero = /^0+$/;
const git = (...args) => execFileSync('git', ['-C', root, ...args], {
  stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
});
const text = (...args) => git(...args).toString('utf8').trim();
const checked = new Set();
let count = 0;

function requireCondition(value, message) {
  if (!value) throw new Error(message);
}

function report(findings) {
  for (const { rule, target } of findings.slice(0, 10)) {
    // A filename or tag can itself contain private information.
    const safeTarget = target.split(':').slice(0, 3).join(':');
    console.error('[privacy]', safeTarget, rule);
  }
  requireCondition(!findings.length, 'Check the reported objects locally. No update approved.');
}

function checkRange(base, head, requireCommits) {
  requireCondition(oid.test(head) && (!base || oid.test(base)), 'Expected exact object IDs.');
  requireCondition(text('cat-file', '-t', head) === 'commit', 'Expected a commit at the tip.');
  if (base) requireCondition(text('cat-file', '-t', base) === 'commit', 'Expected a commit at the base.');
  const revRange = base ? base + '..' + head : head;
  if (checked.has(revRange)) return;
  const result = scanGitHistory(root, { revRange, allowEmpty: !requireCommits });
  report(result.findings);
  requireCondition(!requireCommits || result.checkedCommits > 0, 'No new commits in the requested range.');
  count += result.checkedCommits;
  checked.add(revRange);
}

function peel(id, checkTag) {
  while (text('cat-file', '-t', id) === 'tag') {
    const raw = git('cat-file', 'tag', id);
    if (checkTag) report(scanGitMetadata(raw, id, 'tag'));
    const next = raw.toString('utf8').split('\n', 1)[0].match(/^object ([0-9a-f]+)$/)?.[1];
    requireCondition(next && oid.test(next), 'Invalid tag object.');
    id = next;
  }
  return id;
}

function prePush(destination) {
  let published;
  for (const row of readFileSync(0, 'utf8').split('\n')) {
    if (!row) continue;
    const fields = row.split(' ');
    const [, next, ref, previous] = fields;
    requireCondition(fields.length === 4 && oid.test(next) && oid.test(previous), 'Invalid Git update.');
    if (zero.test(next)) continue; // Deleting a ref publishes no objects.
    requireCondition(ref.startsWith('refs/') && !containsPrivateLabel(ref), 'Check the public ref name.');
    let base = previous;
    if (zero.test(previous)) {
      // A new branch has no old ID. Use the actual destination main, never
      // HEAD^, a possibly stale tracking ref, or an unrelated fetch remote.
      if (published === undefined) {
        const row = text('ls-remote', '--refs', '--', destination, 'refs/heads/main');
        published = row === '' ? null : row.match(/^([0-9a-f]+)\trefs\/heads\/main$/)?.[1];
        requireCondition(published === null || oid.test(published), 'Invalid destination main.');
      }
      base = published;
    }
    checkRange(base && peel(base, false), peel(next, true), false);
  }
}

try {
  const [mode, first, last, ...extra] = process.argv.slice(2);
  requireCondition(first && last && !extra.length, 'Expected range BASE HEAD or pre-push REMOTE URL.');
  requireCondition(text('rev-parse', '--is-shallow-repository') === 'false', 'Fetch complete history before checking.');
  if (mode === 'range') checkRange(first, last, true);
  else if (mode === 'pre-push') prePush(last);
  else throw new Error('Unknown mode.');
  console.error('[privacy] Checked', count, 'commits.');
} catch (error) {
  console.error('[privacy]', error.status !== undefined || error.code
    ? 'History unavailable. Fetch the destination history and check the remote.'
    : error.message);
  process.exitCode = 1;
}
