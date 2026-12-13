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
  <img src=".github/assets/remote-control-agent-dark.png" alt="Nexting — Multi-agent scheduling on your computer, phone control, and wearable input" width="100%">
</p>

<details>
<summary>Watch the raw 45-second unedited Claude Code terminal recording</summary>
<p align="center">
  <img src=".github/assets/demo/hand-over.gif" alt="Unedited terminal recording in Claude Code: hand work to Codex, inspect its pledge, and get back a cross-model reviewed result" width="100%">
</p>
<p align="center"><sub>Recorded on a real project (4-minute wait sped up 14×): Codex states a 2-file scope, implements the feature and tests, Grok Build reviews read-only, and Claude verifies all 7/7 tests pass.</sub></p>
</details>

---

If you pay for more than one coding agent, you probably hit the same three friction points every week:

- **Stranded quota**: Claude hits its limit by Wednesday while Codex or Grok still has most of its window left — and copy-pasting context between terminals gets old fast.
- **Parallel edits collide**: Running multiple agents on one repo means none of them knows which files the others are touching.
- **Tethered to your desk**: Long tasks take 5–10 minutes, and stepping away means missing an approval gate or letting an edit drift.

**Nexting** is an open-source local scheduling layer (MIT, **no Nexting account required — runs on your own machine with your own CLI logins**). Install it into the agent you already work in to get:

- **Live team quota & real track record**: See which agents are installed, how much 5-hour/weekly quota each has left, who is busy, and each agent's per-task-kind first-pass rate and total cost — computed locally with zero extra model calls.
- **Scoped delegation & cross-model review**: Before editing a file, the worker states its goal, time estimate, and exact file list. File clashes are flagged automatically; edits outside scope or over budget pause for your approval; a different model reviews the diff read-only before handing back.
- **Phone board & remote approvals**: Pair the open-source mobile or web client over end-to-end encryption — no VPS required — to watch live progress and approve gates while away from your desk.

## Quickstart

**Requirements**: macOS or Linux · Node.js `^22.13.0 || >=24.0.0` · at least two supported coding agent CLIs signed in with your own accounts (e.g., Claude Code and Codex).

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

The installer builds the local MCP server from this checkout, registers it with Claude Code and Codex, and installs the Nexting skill (the built CLI also supports `nexting-mcp install` / `uninstall`; to uninstall managed files and registrations, run `sh nexting/skills/nexting/install.sh --uninstall`).

For a first run, open a **new conversation** in Claude Code in a disposable Git project. Try these in order. After the second prompt, check the proposed files and confirm the plan. Wait for the tests to finish before asking for review.

- *"Which agents have quota left? Who has tasks assigned by Nexting?"*
- *"Have Codex implement a JavaScript slugify function with node:test. Show me the planned files and wait for my approval before writing. Leave the changes uncommitted."*
- *"Ask another model to do a read-only review of the slugify changes, including new files."*
- *"Ask another agent for an independent plan for handling Unicode in slugify. Compare the designs without editing files."*

> Manual setup for other MCP clients and proxy/cold-start troubleshooting: [Scheduler Quickstart](docs/getting-started/quickstart-scheduler.md) ([中文](docs/zh/quickstart-scheduler.md)).

## How it stays under control

```text
you ──► your lead agent (Claude Code / Codex / ...)
             │  nexting_status     quota, assignments, observed session counts
             │  nexting_sessions   local activity across supported engines
             │  nexting_dispatch   self-contained task + repo + owner + token budget
             ▼
       local scheduler (scope checks, file-clash detection, local ledger)
             │
    ┌────────┼─────────┐
    ▼        ▼         ▼
  Codex    Cursor    Grok Build …     each runs locally under its own login
    │
    └─ state scope ► implement ► independent review ► verified result back to lead
```

> **When to delegate vs. do it directly:**
> For a quick 2-minute edit, let your active agent handle it directly. Multi-agent delegation shines on **self-contained modules, parallel workstreams, balancing multi-subscription quotas, and independent cross-model reviews** (lightweight read-only lookups automatically use a single-step fast path).
> The pledge format and local control socket are open specifications ([spec/pledge.md](spec/pledge.md) · [spec/local-door.md](spec/local-door.md)). See [How it works](docs/concepts/how-it-works.md) and [Benchmarks](docs/reference/benchmarks.md) for details.

## Watch and approve from your phone

Pair the open-source mobile or browser client to view the **exact same local ledger** (`~/.nexting-harness/scheduler`) as your terminal MCP dispatches — check progress, answer approval gates, and continue sessions from anywhere:

- **Zero VPS (Connect bootstrap)**: The relay runs on your own computer while a lightweight Cloudflare Worker (`packages/connect/`) provides a stable HTTPS tunnel URL. Prompts, diffs, and pledges stay end-to-end encrypted and never decrypt at the bootstrap layer; reconnects across restarts without re-scanning.
- **Self-hosted VPS / Tailscale**: Run `packages/relay/` on your own Docker host, or expose it privately over `tailscale serve` with zero third-party involvement.

Setup steps and iOS/Android build instructions: [Connect a Phone](docs/getting-started/connect-phone.md) ([中文](docs/zh/connect-phone.md)).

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
