<h1 align="center">
  <a href="https://nexting.ai"><img src=".github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="GitHub stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS and Linux" />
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

<p align="center"><strong>Agents with Ambition.</strong></p>

<p align="center">
  <img src=".github/assets/agent-scheduling.png" alt="Nexting — Any agent can delegate to another, with remote control from your phone and input from Nexting Ring" width="100%">
</p>

<details>
<summary>See three agents share a task · 12 seconds</summary>

![Claude Code delegates to Codex, Grok reviews the changes, and Claude Code verifies the tests](.github/assets/demo/agent-handoff.gif)

[Watch the original terminal recording with wait time sped up](.github/assets/demo/hand-over.gif)

</details>

## Quickstart

<a name="official-apps--hardware"></a>
<a name="apps--hardware"></a>

**[Nexting App](https://nexting.ai/download)** · Official

<a href="https://nexting.ai/download"><img src=".github/assets/download/desktop.png" alt="Download for Mac and Windows" width="212" /></a> <a href="https://nexting.ai/ios"><img src=".github/assets/download/ios.png" alt="Download on the App Store" width="124" /></a> <a href="https://nexting.ai/android"><img src=".github/assets/download/android.png" alt="Download Android APK" width="124" /></a>

<a name="watch-and-approve-from-your-phone"></a>

**Open Source** · [MIT](LICENSE)

**[Download prebuilt ZIP](https://github.com/Nexting-ai/nexting/releases/download/skill-v0.1.0/nexting-skill.zip)** · [tar.gz](https://github.com/Nexting-ai/nexting/releases/download/skill-v0.1.0/nexting-skill.tar.gz) · [SHA-256](https://github.com/Nexting-ai/nexting/releases/download/skill-v0.1.0/nexting-skill.sha256)

Extract the archive and run this command in the `nexting` folder.

```sh
sh install.sh
```

<a href="packages/harness/"><img src=".github/assets/source/scheduler.svg" alt="Scheduler" /></a> <a href="apps/web/"><img src=".github/assets/source/web.svg" alt="Web" /></a> <a href="apps/ios/"><img src=".github/assets/source/ios.svg" alt="iOS" /></a> <a href="apps/android/"><img src=".github/assets/source/android.svg" alt="Android (experimental)" /></a>

**Start a new chat with your agent.**

> Ask Codex to review your work.

<details>
<summary>Requirements & installation details</summary>

macOS / Linux · Node.js `^22.13.0 || >=24.0.0`

Install and sign in to at least two supported agents. For example, you can ask Claude Code to send its changes to Codex for review.

Nexting runs locally with your existing CLI logins. You don't need a Nexting account.

**Check the installation**

```sh
node ~/.nexting/mcp/nexting-mcp.mjs doctor
```

To uninstall the prebuilt package, run `sh install.sh --uninstall` in the extracted folder.

**Install from source (Git + npm)**

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

The installer builds the local MCP server from source, registers it with Claude Code and Codex where installed, and installs the Nexting skill. See the [setup guide](docs/getting-started/quickstart-scheduler.md) for other clients and troubleshooting.

From the directory where you ran the installer, remove its managed files and registrations with this command.

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

[Connect a phone](docs/getting-started/connect-phone.md) · [Host your own relay](packages/relay/)

</details>

## How it stays under control

- **Before delegation**, compare availability, remaining quota and performance on similar tasks.
- **During edits**, Nexting flags file conflicts and pauses for approval if work exceeds the agreed scope or budget.
- **Before handoff**, another model can review the changes read-only. The agent that assigned the task verifies the result.

[How it works](docs/concepts/how-it-works.md) · [Benchmarks](docs/reference/benchmarks.md) · [Task plans](spec/pledge.md) · [Local control](spec/local-door.md)

<a name="supported-agents-and-platforms"></a>

## Supported agents

Nexting can launch agents from the CLI, **read your existing sessions and continue the ones it started**.

![Claude Code](.github/assets/agents/claude-code.svg)
![Codex](.github/assets/agents/codex.svg)
![Grok Build](.github/assets/agents/grok-build.svg)
![OpenCode](.github/assets/agents/opencode.svg)
![Kimi Code](.github/assets/agents/kimi-code.svg)
![Cursor](.github/assets/agents/cursor.svg)
![Pi](.github/assets/agents/pi.svg)

**Early integrations**

![Antigravity](.github/assets/agents/antigravity.svg)
![DeepSeek Harness](.github/assets/agents/deepseek-harness.svg)
![OpenClaw](.github/assets/agents/openclaw.svg)
![Hermes](.github/assets/agents/hermes.svg)

[Session support by agent](docs/reference/compatibility.md#3-agent-engine-matrix-bridge--phone-sessions) · [Compare tools](docs/concepts/comparison.md)

<details>
<summary>Platform support</summary>

- **Desktop** · Verified on macOS. Linux and Windows support is in progress.
- **Companion clients** · Build the Web, iPhone and Android clients. See [test coverage](docs/reference/compatibility.md) before using a phone.
- **[Nexting Ring](https://nexting.ai/ring)** · In development — Talk to your agent without taking out your phone.

</details>

## What is in this repository

Build [Nexting Community for Mac](apps/nexting/desktop/) with `npm run self-build -- mac`. It keeps a separate workspace, bridge and pairing list.
Build [Community for iPhone](apps/nexting/ios/) with `npm run self-build -- ios-community` to use native sessions and tasks with your own relay.
Build [Community for Android](apps/nexting/android/) with `npm run self-build -- android-community` for native chat, task approvals and reports over HTTPS or forwarded USB.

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

## Contributing & License

Issues and PRs are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

[MIT License](LICENSE), Copyright Nexting AI, Inc. "Nexting" and its icons are trademarks ([NOTICE.md](NOTICE.md)). All third-party agent and model names belong to their respective owners.

> Some package handles retain the internal codename `pinclaw`; Nexting is the public brand.
