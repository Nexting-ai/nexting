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

Use your verified GitHub noreply identity for the author, committer and any trailers. Check the raw author and committer with `git log --format=fuller origin/main..HEAD` and run `npm run export:gate -- --check-history origin/main..HEAD` locally. Use a public summary without ticket numbers, including the final merge subject. A GitHub rebase can replace the committer with a personal address even when the original author used noreply. Keep web-based Git operations private in the account email settings. For a squash merge, select your verified noreply email explicitly with `gh pr merge --squash --author-email` and set a reviewed subject and body. The exact GitHub service committer pair is accepted only in the committer field. Verify the resulting range again after merge.

1. Rotate and revoke any historical credentials externally and verify invalidation.
2. Confirm `python3 .github/export/regen-export.py --check --gate` and `npm test` pass with zero warnings or skipped boundary checks.
3. Audit the target commit range with `node .github/export/export-gate.mjs --check-history <revRange>`.
4. Verify all claims in `README.md`, `README.zh-CN.md`, and [docs/reference/compatibility.md](../reference/compatibility.md) match actual recorded test runs.
5. Preserve existing paths (`devices/`, `hardware-opensource/`, `plugin/`) so existing downstream links and install scripts do not break.
