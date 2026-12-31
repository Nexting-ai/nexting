import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const checkName = 'Team review policy';

// Check current repository permissions, not a PR label, branch name or public
// organization membership. A maintainer may be an outside collaborator.
export async function decide(pr, isAdmin, reviews) {
  if (pr.head.repo?.id === pr.base.repo.id && pr.user?.type === 'User' && await isAdmin(pr.user)) {
    return { allowed: true, reason: 'Team author on a repository branch' };
  }

  const latest = new Map();
  for (const review of await reviews()) {
    const { user, state } = review;
    if (user?.type !== 'User' || user.id === pr.user?.id) continue;
    // The reviews endpoint returns chronological order. A later comment
    // does not revoke an approval, but a dismissal or change request does.
    if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(state)) latest.set(user.id, review);
  }
  let approved = false;
  for (const review of latest.values()) {
    if (!await isAdmin(review.user)) continue;
    if (review.state === 'CHANGES_REQUESTED') return { allowed: false, reason: 'Team requested changes' };
    if (review.state === 'APPROVED' && review.commit_id === pr.head.sha) approved = true;
  }
  return approved
    ? { allowed: true, reason: 'Team approved the current commit' }
    : { allowed: false, reason: 'A team member must approve the current commit' };
}

function api(path, data) {
  const args = ['api', 'repos/{owner}/{repo}/' + path];
  if (data) args.push('--method', 'POST', '--input', '-');
  return JSON.parse(execFileSync('gh', args, {
    encoding: 'utf8', input: data && JSON.stringify(data), maxBuffer: 16 * 1024 * 1024,
  }));
}

function pages(path) {
  const rows = [];
  for (let page = 1; ; page++) {
    const batch = api(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}

// Checks belong to commits, so simultaneous PRs for one SHA must all qualify.
export async function evaluate(prs, isAdmin, reviewsFor) {
  const results = new Map();
  for (const pr of prs) {
    let result;
    try {
      result = await decide(pr, isAdmin, () => reviewsFor(pr));
    } catch {
      // Never leave a previous success in place on a metadata failure.
      result = { allowed: false, reason: 'Could not verify team review', error: true };
    }
    const { sha } = pr.head;
    const group = results.get(sha) ?? { allowed: true, details: [] };
    group.allowed &&= result.allowed;
    if (result.error) group.error = true;
    group.details.push('#' + pr.number + ' ' + result.reason);
    results.set(sha, group);
  }
  return results;
}

async function main() {
  const admins = new Map();
  function isAdmin(user) {
    if (!admins.has(user.id)) {
      const data = api('collaborators/' + encodeURIComponent(user.login) + '/permission');
      admins.set(user.id, data.permission === 'admin' && data.user?.id === user.id);
    }
    return admins.get(user.id);
  }
  const prs = pages('pulls?state=open&base=main');
  const results = await evaluate(prs, isAdmin, pr => pages('pulls/' + pr.number + '/reviews'));
  for (const [sha, result] of results) {
    if (result.error) process.exitCode = 1;
    const title = result.details.join(' | ');
    console.log(sha, result.allowed ? 'pass' : 'blocked', title);
    if (process.argv[2] !== '--publish') continue;
    const conclusion = result.allowed ? 'success' : 'action_required';
    try {
      const previous = api('commits/' + sha + '/check-runs?check_name=' + encodeURIComponent(checkName))
        .check_runs.find(run => run.app?.slug === 'github-actions');
      if (previous?.conclusion === conclusion && previous.output?.summary === title) continue;
      api('check-runs', {
        name: checkName, head_sha: sha, status: 'completed', conclusion,
        output: { title: result.allowed ? 'Team review policy met' : 'Team review needed', summary: title },
      });
    } catch {
      console.error('Could not publish review policy for', sha);
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
