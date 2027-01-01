## Motivation & Summary

<!-- Why is this change needed, and what does it change? -->

## Related Issues

<!-- Link the issue closed by this PR, for example: Closes #<issue-number> -->
Closes #<issue-number>

## Scope

<!-- Check all affected areas. -->

- [ ] `packages/harness/`
- [ ] `packages/bridge/cc-bridge/`
- [ ] `packages/bridge/desktop-bridge/`
- [ ] `packages/relay/`
- [ ] `packages/mcp/`
- [ ] `packages/push/`
- [ ] `packages/connect/`
- [ ] `apps/web/`
- [ ] `apps/ios/`
- [ ] `apps/android/`
- [ ] `devices/`
- [ ] `deploy/`
- [ ] `docs/` / governance / CI

## Local Test Commands & Results

<!-- Paste the exact commands you ran locally and their pass/fail results. -->

```sh
# e.g. python3 .github/export/regen-export.py --check --gate && npm run export:gate
```

- [ ] Regenerated `.github/export/EXPORT.json` with `python3 .github/export/regen-export.py` (required for any file add/edit/delete)
- [ ] `python3 .github/export/regen-export.py --check --gate`
- [ ] `npm run export:gate`
- [ ] `npm run test:boundary`
- [ ] Relevant package build and unit tests (`packages/*`, `apps/web`, `devices`)
- [ ] `npm run test:integration` (when touching cross-package protocol, relay, bridge, push, or scheduler flows)

## AI review

<!-- Before merge, record the reviewed head SHA, tool, findings, fixes and remaining risks.
     A maintainer can complete this for contributors. Repeat after new commits. -->

## Breaking Change

- [ ] No breaking changes
- [ ] Yes — breaking change (describe impact and migration steps below)

## Open-source boundary checklist

- [ ] Code and docs comply with the MIT License and `NOTICE.md` trademark boundaries
- [ ] Checked all outgoing commits and ref names locally before publication, including author, committer and message trailers
- [ ] No commercial service endpoints, proprietary paths, secrets, private keys, personal email addresses, or internal tracker references were introduced
- [ ] Updated `docs/licenses/DEPENDENCIES.md` (and `NOTICE.md` if applicable) for any dependency changes
