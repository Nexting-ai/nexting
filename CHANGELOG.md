# Changelog

Notable changes for people using or building on this repository.

## Unreleased

### Added

- **Skill and MCP server** (`skills/nexting/`, `packages/mcp/`): lets the agent you already use inspect installed agents, quota, per-kind first-pass accuracy, and real end-to-end cost, hand work to another agent with a pledge, wait for checked results, and state its own pledges. Zero account, zero server.
- **Scheduler core** (`packages/harness/`): pledges and notary accounting, single owner per work item, quota-aware allocation, independent review, per-kind first-pass and end-to-end cost facts (`summarizeAgentFacts`), token ledger, session snapshots, dispatch decision records, and BYOK accounts.
- **Connect bootstrap** (`packages/connect/`): lightweight Cloudflare Worker assigning each computer one stable HTTPS hostname and remotely managed Cloudflare Tunnel (with edge anti-phishing and cookie stripping) so phones reconnect across restarts without a dedicated VPS.
- **Local door** (`packages/bridge/`): user-only local control socket into the scheduler and an isolated on-demand scheduler host.
- **Specifications** (`spec/`): open specs for pledges and the local control door (draft 0).
- **Self-built clients and relay** (`apps/`, `packages/relay/`, `packages/push/`, `deploy/`): iOS, Android (experimental), and Web clients, plus self-hosted E2EE relay and APNs push gateway.
- **Benchmarks** (`bench/`, `docs/reference/benchmarks.md`): reproducible harness benchmark suites and five deterministic red-line checks.
- **Antigravity App conversations** (`packages/bridge/`): the self-hosted bridge lists the desktop App's conversations beside the CLI's. History, phone messages, stop and approvals go through the open App itself once Nexting is turned on on its Automations page. Until then they are refused, so neither side overwrites the other.

### Changed

- **Session ownership** (`packages/bridge/`, `apps/`): the bridge resumes only a CLI conversation it has a record of creating. It forwards to every other conversation where its own app or terminal can take the message, and otherwise refuses without starting a process. Conversations started from a phone before this version have no such record: continue them on the computer or start a new one. See [the rules](docs/reference/architecture-and-security.md#5-native-engine-isolation--coexistence-with-official-nexting).
- Reorganized the repository front page and `docs/` around Agent scheduling first, with clear reader tracks (`getting-started/`, `concepts/`, `reference/`, `maintainers/`, and `zh/`).
- Kept `devices/`, `hardware-opensource/`, and `plugin/` at their existing paths so external links and install scripts stay intact.
