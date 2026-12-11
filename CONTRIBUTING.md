# Contributing

Issues and pull requests are welcome in English or Chinese.

## Repository layout

| Path | What it is | Checks |
| --- | --- | --- |
| `skills/`, `packages/`, `apps/`, `spec/`, `bench/`, `deploy/`, `docs/`, `tests/`, `scripts/` | Scheduler core, MCP & Skill, bridge, Connect bootstrap, relay, push, and self-built clients | `npm test` at the root |
| `devices/` | Open device SDK and wire protocol | `npm run check` in `devices/` |
| `hardware-opensource/`, `plugin/`, `agent-bus/` | DIY voice PIN, OpenClaw plugin, and earlier group-chat bus | Reviewed by hand |

## Run checks locally

Requires Node.js 22.13+ (22 series) or Node.js 24+.

```sh
npm run deps     # install each package's locked dependencies
npm run build    # build all packages
npm test         # boundary gate, package unit tests, and integration tests
```

No default test calls a live model or the network. Tests that drive real installed agent CLIs are off unless `HARNESS_REAL_CLI=1` is set.

## Hygiene and export boundaries

`npm run export:gate` runs first in `npm test`. It enforces:

- no private keys, provider credentials, or inline high-entropy secrets;
- no internal ticket numbers, private repository paths, or dated incident notes in source or docs (write the technical reason, not internal history);
- no commercial service endpoints inside open-source code;
- no symlinks or git submodules;
- exact parity with `EXPORT.json`.

For maintainers updating `EXPORT.json` or auditing Git history before a public export, see [docs/maintainers/release-and-export.md](docs/maintainers/release-and-export.md).

## Pull request guidelines

- Keep each pull request focused on one change and state why it is needed.
- Report what you actually ran and what you could not run (for example, "not verified on Windows").
- Behavioral changes should include a test that fails without the fix.
- Only list an engine or platform as verified in [docs/reference/compatibility.md](docs/reference/compatibility.md) after it has been run end to end.

## Security

Do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
