# Release & Export Hygiene (Maintainer SOP)

This document is for repository maintainers managing `.github/export/EXPORT.json`, running the automated boundary gate, and reviewing material for its first public release. End users do not need anything on this page.

## 1. Automated Export Gate (`.github/export/export-gate.mjs`)

The zero-dependency hygiene gate runs automatically at the start of `npm test` (`npm run export:gate`) and enforces three red lines:

1. **Secrets & private keys:** Scans text files, UTF-16 text, and printable binary runs for PEM/OpenSSH private keys, provider credential prefixes, and high-entropy inline secret assignments. Rejects symlinks and Git submodules.
2. **Commercial boundaries & manifest parity:** Blocks commercial service endpoints outside front-page links, private repository paths, internal ticket numbers, dated incident notes, and private provenance tokens. Verifies exact two-way SHA-256 parity between the working tree and `EXPORT.json`.
3. **Git history audit (pre-publish):** Running `--check-history <revRange>` inspects raw commit objects (`git cat-file commit` + `git ls-tree -r`) to confirm author/committer/trailer email domains match the allowed list (default `users.noreply.github.com`, rejecting personal email domains) and that no secret or private path existed even in deleted historical trees.

## 2. Regenerating `EXPORT.json`

Both the file scan and the history scan include the separately published device SDK, DIY hardware, plugin and repository assets. These stay outside the software snapshot. The device security contact, DIY credits and hosted plugin vendor links are pinned by path and full file digest in `.github/export/reviewed-public-links.json`. Manually review each changed link, its purpose and the entire file before updating a digest. The pins only cover vendor links. All other checks still run.

`EXPORT.json` lists every in-scope file path and its SHA-256 digest. It proves exact exported bytes; it does not replace human code review. After adding, removing, or modifying tracked files:

```sh
git add -- <reviewed-paths>
python3 .github/export/regen-export.py                     # updates .github/export/EXPORT.json (release: public-source)
python3 .github/export/regen-export.py --check --gate      # verifies parity + runs export-gate
npm run export:gate                                 # standalone gate check
```

Useful audit flags:

```sh
python3 .github/export/regen-export.py --rev HEAD
node .github/export/export-gate.mjs --check-history <revRange>
node .github/export/export-gate.mjs --export-dir /path/to/clean-public-snapshot --json
```

The `release` field defaults to `public-source`; boundary tests reject any value containing `private`.

## 3. Pre-Publication Checklist

Develop directly on a branch of the public project or a fork. Keep an isolated checkout with no private remote. Never push private history. The working-tree receipt includes non-ignored untracked files. Inspect the complete candidate first. Review devices, DIY hardware, plugins, repository assets and device workflows separately because the common receipt excludes them.

Before the first public push of a change, check the entire proposed range locally, including deleted files and author metadata. A check after the push cannot retract an exposure.

Follow the [public identity checks](#public-git-identity) before publishing.

1. Rotate and revoke any historical credentials externally and verify invalidation.
2. Confirm `python3 .github/export/regen-export.py --check --gate` and `npm test` pass with zero warnings or skipped boundary checks.
3. Audit the target commit range with `node .github/export/export-gate.mjs --check-history <revRange>`.
4. Verify all claims in `README.md`, `README.zh-CN.md`, and [docs/reference/compatibility.md](../reference/compatibility.md) match actual recorded test runs.
5. Preserve existing paths (`devices/`, `hardware-opensource/`, `plugin/`) so existing downstream links and install scripts do not break.

## Public Git identity

### Local setup

1. In [GitHub email settings](https://github.com/settings/emails), enable **Keep my email addresses private** and **Block command line pushes that expose my email**. The latter [examines the latest author](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/blocking-command-line-pushes-that-expose-your-personal-email-address). Earlier commits, committers and trailers still need local checks.
2. Set `git config --local user.name` and `git config --local user.email` with your chosen public display name and the exact noreply address GitHub assigns you. Inspect `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT` privately. Shell overrides, additional clones and graphical tools can supply different identities.
3. Install the check from a reviewed, trusted revision in a full public clone. Keep its files outside the checkout so switching branches cannot swap the code the hook runs. The following setup for POSIX shells requires Git with [config-based hooks](https://git-scm.com/docs/git-config#Documentation/git-config.txt-hookltfriendly-namegtcommand) and the project's Node version. Run it in the repository root. Review any existing hook named `nexting-privacy` before updating it.

```sh
(
  set -eu
  umask 077
  guard=$(mktemp -d "$HOME/.nexting-privacy.XXXXXX")
  for file in check-push.mjs export-gate.mjs reviewed-public-links.json; do
    cp ".github/export/$file" "$guard/"
  done
  git config --local hook.nexting-privacy.command "node \"$guard/check-push.mjs\" pre-push"
  git config --local hook.nexting-privacy.event pre-push
  git hook list pre-push
)
```

On older Git, use an executable pre-push hook that runs `node "/absolute/trusted/path/check-push.mjs" pre-push "$@"` with Git's original standard input. Preserve existing checks and give each the complete ref list. Verify the hook in a disposable local repo before relying on it. Review and refresh the trusted copy after a policy update.

### Before pushing

The hook checks every destination ref before sending objects. For an existing ref it uses the remote's old object ID. For a new ref it queries the push destination's current `main`. When there is no main it checks the full reachable history. An unavailable base or shallow clone blocks the push. Fetch the complete destination history first. A pure deletion publishes no objects. Annotated tag identities are checked even when the commit was already public.

For a manual check of a new branch against public main, fetch the intended remote and inspect the exact proposed IDs. Use the actual old destination ID for branch updates.

```sh
git fetch origin main
base=$(git rev-parse refs/remotes/origin/main)
tip=$(git rev-parse HEAD)
node .github/export/check-push.mjs range "$base" "$tip"
```

Use verified GitHub noreply addresses throughout. Only GitHub's exact service identity can use its service address as committer. The literal public Dependabot support sign-off is recognized only with the standard bot author and GitHub service committer. This text conveys no trust or approval. The check prints short commit IDs, fields and rule names. Inspect any flagged objects privately. Repair unpublished work and rerun the check before sending it anywhere. Never bypass the check.

### Review and merge

The required read-only PR job checks the event's base through its head, including merge parents and their embedded tag metadata. It excludes the temporary GitHub merge commit, then verifies the merged files and receipt separately. Review changes to this gate and its workflow independently. Manual build runs have no PR range.

Follow [team review and merge rules](../../CONTRIBUTING.md#who-can-merge). Avoid [GitHub Rebase and merge](https://docs.github.com/en/pull-requests/reference/pull-request-merges), which regenerates the committer. Prefer preserving the reviewed commits when repository policy permits. For a squash, select the verified noreply address explicitly. For a merge or squash, replace generated titles that include a PR number and review the final message and trailers. Save the pre-merge base. Fetch again after merge and run the range check from that saved base to the actual merge ID.

If publication already occurred, halt additional pushes, report only the affected revision and field through a private channel and review the cause. New email settings do not erase prior commits. Never rewrite shared history or change other people's accounts as part of a routine check.
