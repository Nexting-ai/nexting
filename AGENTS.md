# Nexting software development

This is the public source of truth for Nexting software. A contributor must be able to build, inspect, test and improve it using this checkout and their own tools. Work in English or Chinese.

## Before editing

- Check the repository, branch, remotes, working tree and staged files. Use a separate public clone. A contributor's fork is fine. Never push private history or pull a private tree into this checkout.
- Read `CONTRIBUTING.md` and the current inventory in `docs/concepts/open-vs-closed.md` or `docs/zh/open-vs-closed.md`. For devices also read `devices/AGENTS.md`. Check actual callers and tests. A planned migration does not establish that a module is available here.
- Develop shared fixes, clients, agent adapters, protocols and self-hosted services here first. Make one public change with a regression test. Downstream products adopt reviewed commits by immutable revision. Do not maintain parallel patches.
- For a mixed feature, define the portable interface and a local or simulated implementation here. Keep operator services, production hardware, credentials, signing, real data and deployment details out. Use synthetic examples. Preserve access checks, revocation and account boundaries. Never require a commercial account, production endpoint or private package for a public build.
- Migration needs explicit authority to publish the particular material, license and provenance review, clean history and an independent public build. Existing SDKs and reference hardware keep their own licenses. Follow `NOTICE.md` and `SECURITY.md`.

## Build and review

1. Use the targeted local checks in `CONTRIBUTING.md`. For a new checkout run `npm run deps` and `npm run build`. Test the affected behavior, including failure and recovery. Check both old and new peers when changing a protocol.
2. Review staged, unstaged and untracked files. Stage only task paths. Regenerate the receipt with `python3 .github/export/regen-export.py`, inspect it, run `python3 .github/export/regen-export.py --check --gate` and `npm run test:boundary`. Follow `docs/maintainers/release-and-export.md` before any public push. Review excluded paths separately.
3. Submit a focused PR when requested. Follow CONTRIBUTING.md. Record an AI review of the current commit, pass required checks and resolve threads. Human repository admins can self-merge their own same-repository PRs. Forks, bots and other authors need another human admin’s approval on the current commit. Never approve on someone else’s behalf or bypass checks. Keep public discussion free of confidential links, logs and identifiers. Report the exact commit, commands, results and untested platforms.
4. Contributors can build and test their own copies. Use their own signing identities, storage and devices with consent. Never replace an official install, publish a package, sign an official build or deploy merely because a build passed or the requester has admin access.
5. Keep this file and `.claude/rules/software-development.md` identical. Both clients must start with the same development rules.
