import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scanGitHistory, scanGitMetadata } from '../../.github/export/export-gate.mjs';

const guard = fileURLToPath(new URL('../../.github/export/check-push.mjs', import.meta.url));
const sender = '12+contributor@users.noreply.github.com';
const privateAddress = 'internal' + '@' + 'staff.example.org';
const zero = '0'.repeat(40);

function repository(t) {
  const base = mkdtempSync(join(tmpdir(), 'nexting-history-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'client'), remote = join(base, 'server.git');
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: join(base, 'global'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Maintainer', GIT_COMMITTER_NAME: 'Maintainer',
    GIT_AUTHOR_EMAIL: sender, GIT_COMMITTER_EMAIL: sender, GIT_DEFAULT_HASH: 'sha1',
  };
  for (const key of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) delete env[key];
  const run = (dir, args, identity = {}) => execFileSync('git', ['-C', dir, ...args], {
    env: { ...env, ...identity }, encoding: 'utf8', stdio: 'pipe',
  }).trim();
  run(base, ['init', '-q', '-b', 'main', root]);
  run(base, ['init', '-q', '--bare', '-b', 'main', remote]);
  const git = (...args) => run(root, args);
  const commit = (overrides = {}, message = 'Change') => {
    run(root, ['commit', '-q', '--allow-empty', '-m', message], overrides);
    return git('rev-parse', 'HEAD');
  };
  const inspect = (args, input = '', cwd = root) => spawnSync(process.execPath, [guard, ...args], {
    cwd, env, input, encoding: 'utf8',
  });
  git('remote', 'add', 'origin', remote);
  return { base, root, remote, env, run, git, commit, inspect };
}

test('raw identity checks reject ambiguous author, display names, folded and custom trailers without revealing values', t => {
  const { root, commit } = repository(t);
  for (const [overrides, body] of [
    [{ GIT_COMMITTER_NAME: 'Writer ' + privateAddress }, 'Note'],
    [{ GIT_AUTHOR_EMAIL: privateAddress + '@users.noreply.github.com' }, 'Note'],
    [{}, 'Note\n\nSigned-off-by: Writer\n <' + privateAddress + '>'],
    [{}, 'Note\n\nAssisted-by: Writer <' + privateAddress + '>'],
    [{}, 'Note\n\nTested-by: Writer <someone@local>'],
    [{}, 'Note\n\nAddress changed to ' + privateAddress],
  ]) {
    const sha = commit(overrides, body);
    const result = scanGitHistory(root, { revRange: sha + '^!' });
    assert.equal(result.checkedCommits, 1);
    assert.ok(result.findings.length > 0, sha);
    assert.doesNotMatch(JSON.stringify(result), /staff\.example|someone@/);
  }
});

test('PR range excludes older history and catches a prior leak, a side branch and replacement committer', t => {
  const { git, commit, inspect } = repository(t);
  const before = commit({ GIT_AUTHOR_EMAIL: privateAddress });
  const clean = commit();
  const check = (from, to) => inspect(['range', from, to]);
  assert.equal(check(before, clean).status, 0);
  assert.ok(scanGitHistory(git('rev-parse', '--show-toplevel'), { revRange: clean + '..' + clean }).findings.length);
  for (const invalid of [clean, zero, 'HEAD', '--all', 'ff'.repeat(20)]) {
    assert.notEqual(check(clean, invalid).status, 0);
  }
  git('switch', '-qc', 'parallel');
  const leaked = commit({ GIT_COMMITTER_EMAIL: privateAddress });
  commit();
  git('switch', '-q', 'main');
  commit();
  git('merge', '--no-ff', '-qm', 'Combine', 'parallel');
  const mergeTip = git('rev-parse', 'HEAD');
  // Local git-replace entries must not obscure the published objects.
  git('replace', leaked, clean);
  const error = check(before, mergeTip);
  assert.equal(error.status, 1);
  assert.match(error.stderr, new RegExp(leaked.slice(0, 12) + ':committer'));
  assert.doesNotMatch(error.stderr, /internal@|example\.org/);
  git('replace', '-d', leaked);
  git('switch', '-qc', 'replacement', before);
  const next = commit({ GIT_COMMITTER_EMAIL: privateAddress });
  assert.equal(git('rev-parse', clean + '^{tree}'), git('rev-parse', next + '^{tree}'));
  assert.equal(check(before, next).status, 1);
});

test('a public automation sign-off requires both exact identities and the literal vendor line', t => {
  const { root, commit } = repository(t);
  const bot = {
    GIT_AUTHOR_NAME: 'dependabot[bot]', GIT_AUTHOR_EMAIL: '49699333+dependabot[bot]@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'noreply@github.com',
  };
  const signoff = 'Signed-off-by: dependabot[bot] <support@github.com>';
  function check(identity, trailer) {
    const tip = commit(identity, 'Update package\n\n' + trailer);
    return scanGitHistory(root, { revRange: tip + '^!' }).findings;
  }
  assert.deepEqual(check(bot, signoff), []);
  assert.ok(check({ ...bot, GIT_AUTHOR_NAME: 'Human' }, signoff).length);
  assert.ok(check({ ...bot, GIT_COMMITTER_EMAIL: sender }, signoff).length);
  assert.ok(check(bot, signoff.replace('support@', 'contributor@')).length);
  assert.ok(check(bot, signoff + '\nReviewed-by: Dev <' + privateAddress + '>').length);
  assert.ok(check(bot, 'Co-authored-by: dependabot[bot] <support@github.com>').length);
});

test('duplicate identities fail even if the last one is compliant', () => {
  const author = 'author Maintainer <' + sender + '> 1700000000 +0000\n';
  const raw = Buffer.from(author.replace(sender, privateAddress) + author + author.replace('author', 'committer') + '\nNote');
  assert.ok(scanGitMetadata(raw, 'a'.repeat(40), 'commit').some(f => f.rule === 'history-invalid-identity'));
});

test('a shallow range cannot attest to an unobserved parent', t => {
  const { base, root, commit, run, inspect } = repository(t);
  const old = commit();
  commit({ GIT_AUTHOR_EMAIL: privateAddress });
  const current = commit();
  const shallow = join(base, 'shallow');
  run(base, ['clone', '--quiet', '--depth=1', pathToFileURL(root).href, shallow]);
  const result = inspect(['range', old, current], '', shallow);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /complete history/);
  assert.ok(scanGitHistory(shallow).findings.length);
});

test('a real pre-push hook blocks the first transfer, later updates, tags and mixed refspecs', { skip: process.platform === 'win32' }, t => {
  const { env, git, root, remote, commit, run } = repository(t);
  const hook = join(root, '.git/hooks/pre-push');
  writeFileSync(hook, '#!/bin/sh\nexec "$GUARD_NODE" "$GUARD_SCRIPT" pre-push "$@"\n');
  chmodSync(hook, 0o755);
  function push(...args) {
    return spawnSync('git', ['-C', root, 'push', 'origin', ...args], {
      env: { ...env, GUARD_NODE: process.execPath, GUARD_SCRIPT: guard }, encoding: 'utf8',
    });
  }
  const remoteHeads = () => run(remote, ['for-each-ref', '--format=%(refname) %(objectname)']);
  const blocked = (...args) => {
    const before = remoteHeads();
    const result = push(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /privacy/);
    const diagnostics = result.stderr.split('\n').filter(line => line.startsWith('[privacy]'));
    assert.doesNotMatch(diagnostics.join('\n'), /staff\.example|internal@|owner@/);
    assert.equal(remoteHeads(), before);
  };
  const privateCommit = commit({ GIT_AUTHOR_EMAIL: privateAddress });
  commit();
  blocked('main');
  // Simulate an existing public baseline without the local hook.
  run(remote, ['fetch', '--quiet', root, privateCommit + ':refs/heads/main']);
  git('fetch', '-q', 'origin');
  const published = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'topic');
  assert.equal(push('topic').status, 0);
  assert.match(remoteHeads(), new RegExp('refs/heads/topic ' + published));
  git('branch', 'other-clean');
  blocked('topic:refs/heads/contact-' + privateAddress);
  commit({ GIT_COMMITTER_EMAIL: privateAddress });
  commit();
  blocked('topic');
  blocked('other-clean', 'topic:another-new-branch');
  run(root, ['tag', '-a', 'private-tagger', '-m', 'Version', published], { GIT_COMMITTER_EMAIL: privateAddress });
  blocked('refs/tags/private-tagger');
  git('tag', '-a', 'outer', '-m', 'Tag of a tag', 'private-tagger');
  blocked('refs/tags/outer');
  git('tag', '-a', 'public-tagger', '-m', 'Version', published);
  assert.equal(push('refs/tags/public-tagger').status, 0);
  assert.equal(push(':refs/heads/topic').status, 0);
  const filename = 'owner@' + ['out', 'look', '.com'].join('');
  git('switch', '-qc', 'filename', published);
  writeFileSync(join(root, filename), 'notes');
  git('add', filename);
  commit();
  blocked('filename');
  git('switch', '-qc', 'deleted', published);
  writeFileSync(join(root, 'removed.txt'), 'Contact: owner@' + ['out', 'look', '.com'].join(''));
  git('add', 'removed.txt');
  commit();
  git('rm', '-q', 'removed.txt');
  commit();
  blocked('deleted');
});

test('addresses in merge-embedded tags travel with a branch even when no tag ref is pushed', t => {
  const { root, env, git, run, commit, inspect } = repository(t);
  const parent = commit();
  git('switch', '-qc', 'feature');
  const feature = commit();
  run(root, ['tag', '-a', 'milestone', '-m', 'Release'], { GIT_COMMITTER_EMAIL: privateAddress });
  git('switch', '-q', 'main');
  const ours = commit({}, 'Second branch');
  git('merge', '--no-ff', '-qm', 'Combined work', feature);
  const raw = git('cat-file', 'commit', 'HEAD');
  const tag = git('cat-file', 'tag', 'milestone');
  for (const embedded of [tag, tag.replace(privateAddress, sender) + '\nContact ' + privateAddress]) {
    const header = '\nmergetag ' + embedded.replaceAll('\n', '\n ');
    const input = raw.replace('\n\n', header + '\n\n') + '\n';
    const tip = execFileSync('git', ['-C', root, 'hash-object', '-t', 'commit', '-w', '--stdin'], {
      env, input, encoding: 'utf8',
    }).trim();
    const check = inspect(['range', parent, tip]);
    assert.equal(check.status, 1);
    assert.match(check.stderr, new RegExp(tip.slice(0, 12) + ':mergetag'));
    assert.doesNotMatch(check.stderr, /internal@|staff\.example/);
  }
  assert.equal(inspect(['range', ours, git('rev-parse', 'HEAD')]).status, 0);
});

test('ordinary asset names and package scopes pass, international addresses do not', t => {
  const { root, commit } = repository(t);
  for (const [message, ok] of [
    ['Update icon@2x.png and <@scope/pkg>', true],
    ['Review image@3x.webp', true],
    ['Reviewed-by: Contributor <owner@2x.png>', false],
    ['Co-authored-by: Contributor <owner@local>', false],
    ['Contact 联系人@公司.测试', false],
  ]) {
    const id = commit({}, message);
    const result = scanGitHistory(root, { revRange: id + '^!' });
    assert.equal(result.findings.length === 0, ok, id);
  }
});

test('the required read-only PR job checks exact commits in addition to the merged tree', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const gate = workflow.split('\n  export-gate:')[1].split('\n  dependency-review:')[0];
  assert.match(gate, /fetch-depth: 0/);
  assert.match(gate, /persist-credentials: false/);
  assert.match(gate, /github\.event\.pull_request\.base\.sha/);
  assert.match(gate, /github\.event\.pull_request\.head\.sha/);
  assert.match(gate, /check-push\.mjs range "\$PUBLIC_BASE" "\$PUBLIC_HEAD"/);
  assert.match(gate, /regen-export\.py --check --gate/);
  assert.doesNotMatch(workflow, /pull_request_target|contents: write/);
});
