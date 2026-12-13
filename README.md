<h1 align="center">
  <a href="https://nexting.ai"><img src=".github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="GitHub stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS and Linux" />
  <img src="https://img.shields.io/badge/Claude%20Code-D97757?style=flat&amp;logo=claude&amp;logoColor=white" alt="Works with Claude Code" />
  <img src="https://img.shields.io/badge/Codex-10A37F?style=flat" alt="Works with Codex" />
  <img src="https://img.shields.io/badge/Cursor-000000?style=flat&amp;logo=cursor&amp;logoColor=white" alt="Works with Cursor" />
  <img src="https://img.shields.io/badge/Grok-000000?style=flat&amp;logo=x&amp;logoColor=white" alt="Works with Grok" />
  <a href="https://nexting.ai"><img src="https://img.shields.io/badge/nexting.ai-E85D26?style=flat" alt="nexting.ai" /></a>
</p>

<p align="center">
  <sub><a href="README.zh-CN.md">中文</a> · <a href="docs/readme/README.ja.md">日本語</a> · <a href="docs/readme/README.ko.md">한국어</a> · <a href="docs/readme/README.es.md">Español</a> · <a href="docs/readme/README.fr.md">Français</a> · <a href="docs/readme/README.de.md">Deutsch</a> · <a href="docs/readme/README.pt.md">Português</a> · <a href="docs/readme/README.ru.md">Русский</a> · <a href="docs/readme/README.tr.md">Türkçe</a></sub>
</p>

<h2 align="center">Live scheduling for the agents you already run.</h2>

<p align="center">
  Open source. Give your agent the power to schedule agents the way you do — reading each one's live context and handing every task to the agent that already knows it best.<br>
  One line from your phone or ring is enough: less cognitive load, more attention for what matters.
</p>

<h3 align="center">
  <a href="#quickstart"><ins>Quickstart</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#how-it-stays-under-control">Guardrails</a> ·
    <a href="#watch-and-approve-from-your-phone">Phone board</a> ·
    <a href="#supported-agents-and-platforms">Compatibility</a> ·
    <a href="docs/README.md">Docs</a>
  </sub>
</p>

<p align="center">
  <img src=".github/assets/agent-scheduling.png" alt="Nexting — Any agent can delegate to another, with remote control from your phone and input from Nexting Ring" width="100%">
</p>

<details>
<summary>See three agents share a task · 12 seconds</summary>

![Claude Code delegates to Codex, Grok reviews the changes, and Claude Code verifies the tests](.github/assets/demo/agent-handoff.gif)

[Watch the original terminal recording with wait time sped up](.github/assets/demo/hand-over.gif)

</details>

## Quickstart

Nexting runs locally with your existing CLI logins. You don't need a Nexting account.

**Requirements** · macOS or Linux and Node.js 22.13+ (22.x) or 24+. Sign in to Claude Code and Codex for this example.

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

Open a **new conversation** in Claude Code inside a disposable Git repository and try this prompt.

> Ask Codex to turn article titles into URL slugs with a JavaScript function and add tests. Show me the file list and wait for my approval before editing. Leave the changes uncommitted.

Review the file list before giving Codex the go-ahead.

<details>
<summary>Installation details, other clients and uninstall</summary>

The installer builds the local MCP server from source, registers it with Claude Code and Codex where installed, and installs the Nexting skill. See the [setup guide](docs/getting-started/quickstart-scheduler.md) for other clients and troubleshooting.

From the directory where you ran the installer, remove its managed files and registrations with this command.

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

</details>

## How it stays under control

- **Before delegation**, use `nexting_status` to compare availability, quota and performance. [Inspect local activity](docs/reference/local-sessions.md) with `nexting_sessions` without querying providers.
- **During edits**, Nexting flags file conflicts and pauses for approval if work exceeds the agreed scope or budget.
- **Before handoff**, another model can review the changes read-only. The agent that assigned the task verifies the result.

[How it works](docs/concepts/how-it-works.md) · [Benchmarks](docs/reference/benchmarks.md) · [Task plans](spec/pledge.md) · [Local control](spec/local-door.md)

## Watch and approve from your phone

Pair your phone or browser to follow progress, approve requests and continue the conversation. Connect supports end-to-end encryption without a VPS.

[Connect a phone](docs/getting-started/connect-phone.md) · [Host your own relay](packages/relay/)

## Supported agents and platforms

| Area | Status | Details |
| --- | --- | --- |
| **Coding agents** | **Supported** | Claude Code, Codex, Cursor, Grok Build, OpenCode, Kimi Code, Pi |
| **Additional ACP / CLI agents** | **Discovery / in progress** | Antigravity, Hermes, OpenClaw, DeepSeek Harness, plus any ACP-compatible agent |
| **Desktop & scheduler** | **macOS verified** | Linux and Windows support in progress |
| **Companion clients** | **Web & iOS buildable** | Browser client and self-built iOS client; Android client is experimental |

For detailed per-engine verification evidence and open qualification items, see the [Compatibility Matrix](docs/reference/compatibility.md). For how Nexting compares with `agent-cast`, Orca, T3 Code, and Autoloop, see [How it differs](docs/concepts/comparison.md).

## What is in this repository

| Area | Paths | What it does |
| --- | --- | --- |
| **Agent entry (Skill + MCP)** | [skills/nexting/](skills/nexting/) · [packages/mcp/](packages/mcp/README.md) | Skill and local MCP server for Claude Code / Codex (supports `install` / `uninstall`) |
| **Scheduler core** | [packages/harness/](packages/harness/README.md) | Quota tracking, scope/pledge checks, file-clash detection, independent review, and token ledger |
| **Local bridge & adapters** | [packages/bridge/](packages/bridge/README.md) | Native CLI & ACP agent adapters and local supervisor daemon |
| **Phone tunnel & relay** | [packages/connect/](packages/connect/README.md) · [packages/relay/](packages/relay/) · [packages/push/](packages/push/) | Zero-VPS tunnel bootstrap, E2EE relay, and self-hosted APNs gateway ([Connect a Phone](docs/getting-started/connect-phone.md)) |
| **Open companion clients** | [apps/web/](apps/web/) · [apps/ios/](apps/ios/) · [apps/android/](apps/android/) | Browser board and self-built mobile clients |

<details>
<summary>Open specifications, benchmarks, open-vs-closed boundaries, and hardware / ecosystem modules</summary>

- **Specs & benchmarks**: [spec/](spec/) (pledge & local control specs) · [bench/](bench/) (reproducible routing & guardrail benchmarks)
- **Comparisons & boundaries**: [How it differs](docs/concepts/comparison.md) · [Open vs. commercial boundaries](docs/concepts/open-vs-closed.md) ([中文](docs/zh/open-vs-closed.md))
- **Hardware & ecosystem**: [devices/](devices/) (open hardware device SDK) · [hardware-opensource/](hardware-opensource/) (DIY voice PIN) · [plugin/](plugin/) (OpenClaw channel plugin)

</details>

## Official apps & hardware

Everything a single developer needs to schedule and supervise agents on their own computer is MIT-licensed here. If you prefer signed official apps, multi-computer cloud orchestration, remote desktop control, managed model billing, or wearable voice input:

- **[Nexting App](https://nexting.ai)** (iPhone, Android, Mac, Windows): official signed apps with accounts, managed sync, multi-computer orchestration, and remote control.
- **[Nexting Ring](https://nexting.ai/ring)**: in development — talk to your lead agent without taking out your phone.

## Contributing & License

Issues and PRs are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

[MIT License](LICENSE), Copyright Nexting AI, Inc. "Nexting" and its icons are trademarks ([NOTICE.md](NOTICE.md)). All third-party agent and model names belong to their respective owners.

> Some package handles retain the internal codename `pinclaw`; Nexting is the public brand.
