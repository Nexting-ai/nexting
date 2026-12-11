## Summary

<!-- Briefly describe what this pull request changes and why. -->

## Scope

<!-- Check all affected areas. -->

- [ ] `packages/harness/`
- [ ] `packages/bridge/cc-bridge/`
- [ ] `packages/bridge/desktop-bridge/`
- [ ] `packages/relay/`
- [ ] `packages/push/`
- [ ] `apps/web/`
- [ ] `apps/ios/`
- [ ] `apps/android/`
- [ ] `deploy/`
- [ ] `docs/` / governance / CI

## Verification

<!-- List the exact commands you ran and their outcomes. -->

- [ ] Regenerated `.github/export/EXPORT.json` with `python3 .github/export/regen-export.py` (required for any file add/edit/delete)
- [ ] `python3 .github/export/regen-export.py --check --gate`
- [ ] `npm run export:gate`
- [ ] `npm run test:boundary`
- [ ] Relevant package build and unit tests (`harness`, `packages/bridge/*`, `relay`, `push`, `web`)
- [ ] `npm run test:integration` (when touching cross-package protocol, relay, bridge, push, or scheduler flows)

## Open-source boundary checklist

- [ ] Code and docs comply with the MIT License and `NOTICE.md` trademark boundaries
- [ ] No commercial service endpoints, proprietary paths, secrets, private keys, personal email addresses, or internal tracker references were introduced
- [ ] Updated `docs/licenses/DEPENDENCIES.md` (and `NOTICE.md` if applicable) for any dependency changes

## Related issues

<!-- Replace placeholder with the issue number, for example: Closes #<issue-number> -->
