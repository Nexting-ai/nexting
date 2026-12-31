import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { decide, evaluate } from '../../.github/review-policy.mjs';

const team = { id: 1, type: 'User' };
const other = { id: 2, type: 'User' };
const guest = { id: 3, type: 'User' };
const bot = { id: 4, type: 'Bot' };
const admin = user => [team.id, other.id].includes(user.id);
const pr = (user, repo = 10) => ({
  number: user.id, user, base: { repo: { id: 10 } }, head: { sha: 'current', repo: { id: repo } },
});
const review = (user, state = 'APPROVED', commit_id = 'current') => ({ user, state, commit_id });
const eligible = async (pull, ...reviews) => (await decide(pull, admin, () => reviews)).allowed;

test('only a team account on a repository branch can self-merge', async () => {
  assert.equal(await eligible(pr(team)), true);
  assert.equal(await eligible(pr(team, 20)), false);
  assert.equal(await eligible(pr(team, 20), review(team)), false);
  assert.equal(await eligible(pr(team, 20), review(other)), true);
  assert.equal(await eligible(pr(guest)), false);
  assert.equal(await eligible(pr(bot)), false);
  assert.equal(await eligible(pr(bot), review(team)), true);
});

test('a fork needs a current team decision, independent of labels and comments', async () => {
  const fork = { ...pr(guest, 20), author_association: 'MEMBER', labels: [{ name: 'approved' }] };
  assert.equal(await eligible(fork, review(guest), review(bot), review(team, 'COMMENTED')), false);
  assert.equal(await eligible(fork, review(team, 'APPROVED', 'old')), false);
  assert.equal(await eligible(fork, review(team), review(team, 'DISMISSED')), false);
  assert.equal(await eligible(fork, review(team), review(other, 'CHANGES_REQUESTED')), false);
  assert.equal(await eligible(fork, review(team, 'CHANGES_REQUESTED'), review(team), review(team, 'COMMENTED')), true);
  await assert.rejects(decide(fork, () => { throw new Error('lookup failed'); }, () => [review(team)]), /lookup failed/);
});

test('one commit cannot inherit approval from a different pull request', async () => {
  const prs = [pr(team), pr(guest, 20)];
  for (const order of [prs, [...prs].reverse()]) {
    assert.equal((await evaluate(order, admin, () => [])).get('current').allowed, false);
  }
});

test('failed lookups block the affected commit without blocking other PRs', async () => {
  const fork = pr(guest, 20);
  fork.head.sha = 'fork';
  const results = await evaluate([fork, pr(team)], admin, () => { throw new Error('offline'); });
  assert.equal(results.get('fork').allowed, false);
  assert.equal(results.get('fork').error, true);
  assert.equal(results.get('current').allowed, true);
});

test('the trusted workflow does not execute the contributor branch', async () => {
  const workflow = name => readFile(new URL('../../.github/workflows/' + name, import.meta.url), 'utf8');
  const policy = await workflow('team-review.yml');
  const signal = await workflow('review-event.yml');
  assert.match(policy, /workflow_run:/);
  assert.match(policy, /github\.workflow_sha/);
  assert.match(policy, /checks: write/);
  assert.doesNotMatch(policy, /actions\/checkout|download-artifact|pull_request_review:|pull_request_target:|pull_request:|head_sha/);
  assert.match(signal, /permissions: \{\}/);
  assert.match(signal, /submitted, dismissed/);
});
