# Documentation

Nexting's documentation is organized by what you want to do right now.

## 1. Getting Started

| Guide | What you will accomplish |
| --- | --- |
| [Scheduler Quickstart](getting-started/quickstart-scheduler.md) ([中文](zh/quickstart-scheduler.md)) | Install the Skill + MCP server into Claude Code or Codex in two minutes, run your first pledged task, and fix common proxy or startup issues |
| [Connect a Phone](getting-started/connect-phone.md) ([中文](zh/connect-phone.md)) | Pick the right networking path (Connect zero-server bootstrap, Tailscale private HTTPS, or self-hosted Docker VPS) and build the open-source iOS, Android, or Web client |

## 2. Core Concepts

| Guide | What it explains |
| --- | --- |
| [Session ownership](reference/architecture-and-security.md#5-native-engine-isolation--coexistence-with-official-nexting) ([产品结构 · 会话归属与消息中转](zh/session-ownership.md)) | Which CLI sessions Nexting can resume and how it relays to external owners |
| [How It Works](concepts/how-it-works.md) | Why the lead agent decides from facts, how pledges and the notary work, what per-kind accuracy and end-to-end cost measure, and when **not** to dispatch |
| [How Nexting Differs](concepts/comparison.md) ([中文](zh/comparison.md)) | Honest side-by-side comparison with `agent-cast`, Orca, T3 Code, Happy, and Agent Autoloop |
| [Open Source vs. Commercial](concepts/open-vs-closed.md) ([中文](zh/open-vs-closed.md)) | Exactly which modules are MIT-licensed here, which hosted/hardware services stay proprietary, and our one-way dependency guarantee |

## 3. Architecture, Compatibility & Benchmarks

| Reference | Scope |
| --- | --- |
| [Architecture & Security](reference/architecture-and-security.md) | Threat model, end-to-end encryption, Connect edge anti-phishing and cookie isolation, and per-engine isolation when coexisting with official apps |
| [Compatibility Matrix](reference/compatibility.md) | Verified vs. not-yet-verified support across all 11 engines, platforms, and actions |
| [Benchmarks & Reproduction](reference/benchmarks.md) | Session routing and acceptance results, the five deterministic red lines, and local reproduction commands (detailed suites in [../bench/](../bench/)) |
| [Operations & Recovery](reference/operations.md) | Running, backing up, upgrading, revoking paired devices, and recovering a self-hosted relay |

## 4. Specifications & Maintainers

| Document | Scope |
| --- | --- |
| [Pledge Specification](../spec/pledge.md) | Open record format, lifecycle, and rules for agent pledges (draft 0) |
| [Local Door Specification](../spec/local-door.md) | Wire protocol for local programs connecting to the scheduler socket |
| [Release & Export Hygiene](maintainers/release-and-export.md) | Maintainer SOP for `EXPORT.json`, automated boundary gates, and clean Git history exports |
