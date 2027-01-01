# Contributing

Issues and pull requests are welcome in English or Chinese.

## Where to work

Start with the [shared instructions](AGENTS.md). Codex reads the root guide and Claude Code loads the matching unconditional rule in `.claude/rules/`. Update your checkout and open a new session after these rules change. The boundary suite checks both copies. Personal setup is optional.

Develop general software in this public repository first. A bridge delivery fix, for example, should include synthetic text, attachment, reconnect and duplicate-delivery cases here. If a hosted integration is needed, define a compatible interface and a local implementation here. The operator separately adopts the reviewed commit. Keep the public PR self-contained. See the [current inventory](docs/concepts/open-vs-closed.md) ([中文](docs/zh/open-vs-closed.md)).

See the [self-build guide / 自助构建](docs/getting-started/self-build.md) for individual targets, test identities, installation and verification.

## Repository layout

| Path | What it is | Checks |
| --- | --- | --- |
| `skills/`, `packages/`, `apps/`, `spec/`, `bench/`, `deploy/`, `docs/`, `tests/`, `scripts/` | Scheduler core, MCP & Skill, bridge, Connect bootstrap, relay, push, and self-built clients | `npm test` at the root |
| `shared/`, `packages/terminal-host/`, `packages/managed-pty-host/` | Presentation, terminal state and local hosts | `npm run test:shared` after deps, `npm run self-build -- terminal` |
| `packages/remote-protocol/` | Remote control: protocol, WebRTC peer, Mac host | `swift test` in that package on macOS |
| `apps/nexting/clients/` | Remote control and helpers for Windows and Linux, bridge parts | See the README of each folder |
| `devices/` | Open device SDK and wire protocol | `npm run check` in `devices/` |
| `hardware-opensource/`, `plugin/` | DIY voice PIN and OpenClaw plugin | Reviewed by hand |

## Before your first commit

Enable both [GitHub email protection settings](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/blocking-command-line-pushes-that-expose-your-personal-email-address). Use your verified GitHub noreply address for both Git identities and a name you want published. Follow the [local push guard instructions](docs/maintainers/release-and-export.md#public-git-identity) for each new clone. Review the whole outgoing history, including earlier revisions of files you later removed. Protect branch and tag names too. Drafts and fork branches can be public immediately.

## Run checks locally

Requires Node.js 22.13+ (22 series) or Node.js 24+.

```sh
npm run deps     # install each package's locked dependencies
npm run build    # build all packages
npm test         # boundary gate, package unit tests, and integration tests
```

No default test calls a live model or the network. Tests that drive real installed agent CLIs are off unless `HARNESS_REAL_CLI=1` is set.

## Build your own copy

Use a clean clone of `https://github.com/Nexting-ai/nexting.git` or a fork. Start from the latest merged `main` and record `git rev-parse HEAD`. Run the commands above once, then rebuild just the package you are changing, including its changed dependencies. For example, use `npm --prefix apps/web run build` and `npm --prefix apps/web test` for a Web-only change. Run the full affected suite before a PR.

- [Local scheduler](docs/getting-started/quickstart-scheduler.md) and [self-built phone clients](docs/getting-started/connect-phone.md#build-the-phone-clients) work without waiting for an official release. Use your own identifiers and signing credentials. Check the chosen revision, app identity and device before installing. Keep official data separate.
- Maintainers with workflow access can select **Actions → CI → Run workflow** for an explicitly requested package build and test, **CI Web** for browser tests, or **Bridge platforms** for a specific OS. Check the selected ref, actual job results and commit. Use existing required PR checks first. Do not rerun them just to get another build.
- [Standard hosted runners for public repositories are free](https://docs.github.com/en/billing/concepts/product-billing/github-actions). Larger runners are billed. These checks do not deliver signed desktop or mobile installers. Never run untrusted code with release credentials, commercial service access or a privileged runner.

## Hygiene and export boundaries

`npm run export:gate` runs first in `npm test`. It enforces:

- no private keys, provider credentials, or inline high-entropy secrets;
- no internal ticket numbers, private repository paths, or dated incident notes in source or docs (write the technical reason, not internal history);
- no commercial service endpoints inside open-source code;
- no symlinks or git submodules;
- exact parity with `.github/export/EXPORT.json`.

The required **Export receipt and gate** PR job also scans every incoming commit between the event's exact base and head, separately from the merged tree. A passing check does not retract a previous exposure or predict a future merge identity.

For maintainers updating `.github/export/EXPORT.json` or auditing Git history before a public export, see [docs/maintainers/release-and-export.md](docs/maintainers/release-and-export.md).

## Pull request guidelines

- Keep each pull request focused on one change and state why it is needed.
- Report what you actually ran and what you could not run (for example, "not verified on Windows").
- Behavioral changes should include a test that fails without the fix.
- Only list an engine or platform as verified in [docs/reference/compatibility.md](docs/reference/compatibility.md) after it has been run end to end.

### Who can merge

Every change goes through a PR. Before merging, review the final diff with an AI coding assistant, address blocking findings and record the head SHA, tool, findings and fixes in the PR. A maintainer can do this for contributors. Repeat after new commits. This is a team procedure. GitHub does not run a model or treat AI feedback as human approval.

Keep the branch up to date with `main`, resolve review threads and pass all required automated checks. The **Team review policy** check applies to every path, including workflows and the export receipt.

- A human repository admin opening a PR from a branch in this repository can self-merge without a second person. CODEOWNERS routes optional review requests.
- All other PRs, including forks and bots, need an explicit **Approve** review from a different human repository admin on the current head commit. A team member merges after review. Comments, labels, old approvals and dismissed reviews do not count.

The check reads GitHub metadata using the policy from `main`. It never runs contributor code. If permissions change or a review event is missed, run **Evaluate team review** on `main` and verify the current decision before merging. Never bypass a missing or failed check.

## Security

Do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
