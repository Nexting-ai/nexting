# Open Source vs. Commercial

Nexting develops software here first so anyone can inspect the code, build it independently and contribute improvements. The goal is shared source for the full desktop, mobile, Web, voice and remote-control experience. Operators provide hosted services, production hardware integrations and official distribution separately.

Build the [terminal modules](../../shared/remote-terminal/), [local hosts](../../packages/terminal-host/) and [Swift remote-control packages](../../packages/remote-protocol/) separately. One file holds the service address and product identity. The app windows around it, the control plane, production device integration and hosted operator remain separate. See the [self-build guide](../getting-started/self-build.md).

**Current inventory.** The tables below describe what you can build today. Full desktop, mobile and remote-control implementations move here module by module after rights and privacy review, standalone builds and compatibility tests. A migration plan does not make those implementations available today. See [how to contribute](../../CONTRIBUTING.md).

- **Open Source (this repository, MIT):** Everything a single developer needs to schedule multiple local agents, audit pledges and security boundaries, run reproducible benchmarks, and optionally pair their own phone or browser—with zero account and zero vendor lock-in.
- **Commercial Nexting (separate private repositories):** Zero-setup official store apps, multi-computer cloud orchestration, hosted remote desktop service, managed model billing, aggregated routing priors, and Nexting Ring voice hardware.

The commercial product consumes the open-source core **one-way** as a version-pinned dependency. This repository **never** imports private code, never dials commercial Nexting endpoints, and never collects telemetry.

## Strategic split at a glance

| Layer | Open Source (MIT, this repository) | Commercial Nexting (proprietary) |
| --- | --- | --- |
| **Scheduling core** | Complete single-computer scheduler: pledges & notary, file-scope & read-only verification, quota tracking, per-kind first-pass & end-to-end cost facts, independent review, MCP & Skill entry, single local ledger | Multi-computer orchestration across machines (Computer Link), cloud-hosted agents while your laptop sleeps, commercial dashboard UI |
| **Phone & networking** | Source-level self-built iOS, Android (Community and experimental Lite), and Web clients; self-hosted E2EE relay (`packages/relay/`), APNs gateway (`packages/push/`), and zero-server Cloudflare Tunnel bootstrap (`packages/connect/`) | Official App Store / Google Play / signed & notarized macOS & Windows apps, managed sync & push infrastructure, hosted remote desktop service |
| **Models & benchmarks** | Bring your own native CLI logins or BYOK endpoints; reproducible local benchmark runner (`bench/`) and five deterministic red lines | Managed first-party model catalog & unified token billing; opt-in aggregated cross-task routing priors |
| **Hardware & voice** | Open device SDK (`devices/`) and DIY hardware materials (`hardware-opensource/`) | Production Nexting Ring hardware, proprietary BLE firmware, and hands-free Ring → Phone → Scheduler voice loop |

## Module-by-module boundary

### Open-source modules available here

| Module | Path | Purpose |
| --- | --- | --- |
| Scheduler core & harness | [packages/harness/](../../packages/harness/) | Standalone scheduling kernel, pledges, portable decision/fact calculators, session snapshots, token ledger, BYOK, and benchmark runner |
| Skill & MCP server | [skills/nexting/](../../skills/nexting/) · [packages/mcp/](../../packages/mcp/) | Drop-in MCP tools and skill instructions for Claude Code, Codex, and other MCP clients |
| Session collaboration skill | [skills/nexting-agent-collab/](../../skills/nexting-agent-collab/) · [packages/managed-pty-host/](../../packages/managed-pty-host/) | Lets agents started by the local terminal host find, read and message sessions in the same workspace |
| Open specifications | [spec/](../../spec/) | Wire and record specs for pledges ([pledge.md](../../spec/pledge.md)) and the local control socket ([local-door.md](../../spec/local-door.md)) |
| Computer bridge & adapters | [packages/bridge/](../../packages/bridge/) | Native & ACP engine adapters, headless scheduler step runners, local control door, process supervisor, and E2EE pairing protocol |
| Connect bootstrap Worker | [packages/connect/](../../packages/connect/) | Cloudflare Worker giving computers without a VPS a stable HTTPS tunnel hostname with edge anti-phishing & cookie stripping |
| Self-hosted relay & push | [packages/relay/](../../packages/relay/) · [packages/push/](../../packages/push/) · [deploy/](../../deploy/) | Single- and multi-computer ciphertext relay, self-hosted APNs gateway, one-command launcher, and Docker Compose templates |
| Community clients | [Mac](../../apps/nexting/desktop/) · [iPhone](../../apps/nexting/ios/) · [Android](../../apps/nexting/android/) | Desktop workspace, native terminals and self-hosted bridge. Native phone sessions, tasks, approval decisions and reports. |
| Lite and Web clients | [apps/ios/](../../apps/ios/) · [apps/android/](../../apps/android/) · [apps/web/](../../apps/web/) | Self-signed iOS app with five engine chat displays, experimental Android client, browser client, and shared E2EE library |
| Remote control | [packages/remote-protocol/](../../packages/remote-protocol/) · [apps/nexting/clients/](../../apps/nexting/README.md) | Protocol, WebRTC peer with its patches and build steps, Mac host, Windows and Linux hosts |
| Bridge parts | [nexting-origin](../../apps/nexting/clients/nexting-origin/README.md) · [hermes-bridge](../../apps/nexting/clients/hermes-bridge/README.md) | Verified connections to your service, and a bridge from a local OpenAI-compatible server to a relay |
| Benchmarks & boundary tests | [bench/](../../bench/) · [tests/](../../tests/) · [.github/export/](../../.github/export/) | Reproducible benchmark suites, boundary/export hygiene gates, and end-to-end integration tests |
| Ecosystem & hardware integrations | [devices/](../../devices/) · [hardware-opensource/](../../hardware-opensource/) · [plugin/](../../plugin/) | Open device SDK, DIY voice PIN hardware, and OpenClaw plugin. See the [device license notices](../../devices/NOTICE) for SDK and documentation terms |

### Currently outside this repository

1. **Accounts, authentication, subscriptions & billing:** Commercial user accounts, payment processing, anti-abuse, and credential storage.
2. **Commercial cloud & multi-computer platform:** Multi-tenant cloud orchestration, managed hosted agents, and cloud session/media storage.
3. **Managed model gateway & token settlement:** Upstream provider contracts, unified hosted model billing, and commercial quota routing.
4. **Official full desktop & mobile app shells:** Signed store-distributed apps, commercial UI themes/panels, crash telemetry, and managed updates.
5. **Remote desktop service and app windows:** Sign-in, session claims, signaling and TURN operation, and the remote control screens of the desktop and mobile apps. Capture, encoding, input and peer connection are open.
6. **Production wearables & voice:** Nexting Ring hardware, production firmware, OTA updates, and voice pipelines.
7. **Live operations & secrets:** Operator deployment configs (for example, live Cloudflare bindings for a hosted Connect instance), production databases, logs, signing certificates, and APNs private keys.

For the automated export hygiene checks and maintainer release SOP, see [docs/maintainers/release-and-export.md](../maintainers/release-and-export.md). A Chinese version of this boundary table is available at [docs/zh/open-vs-closed.md](../zh/open-vs-closed.md).
