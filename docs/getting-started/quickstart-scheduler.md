# Scheduler Quickstart

Give the coding agent you already use (Claude Code, Codex, or any MCP client) the ability to inspect your other local agents, delegate work with a pledge, and get independent reviews—in two minutes, with no account and no server.

## Prerequisites

- **OS:** macOS or Linux (Windows is not yet qualified end to end).
- **Node.js:** `22.13+` (22 LTS series) or `24+`.
- **Coding agents:** At least two supported CLIs installed and already signed in under your own accounts (for example `claude`, `codex`, `cursor-agent`, `grok`, `kimi`, `opencode`).

## 1. Install the MCP server and Skill

```sh
git clone https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

What the installer does:
1. Builds the standalone MCP bundle (`nexting-mcp.mjs`, `nexting-scheduler-host.mjs`, `nexting-scheduler-core.mjs`).
2. Registers the `nexting` stdio MCP server in Claude Code and/or Codex when detected.
3. Copies the `nexting` skill (`SKILL.md` and scene templates) into your user skills directory.

Reinstall from the updated checkout to rebuild. The installer records managed files and CLI profiles in `~/.nexting/mcp-install.json`. It stops on name conflicts or edits. A recognized older installation without a receipt is backed up under `~/.nexting/before-upgrade-*` on upgrade. If an older scheduler is still running, finish its active tasks and restart it before requesting plan review.

Run the following command with the same CLI profiles available. It removes managed registrations and unchanged installed files. Edited files, backups and scheduler history are kept. The standalone scheduler exits after about ten idle minutes. Uninstalling does not stop ongoing work. Remove any manual registrations in their clients separately.

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

### Other MCP clients

Add a stdio MCP server pointing at:

```sh
node ~/.nexting/mcp/nexting-mcp.mjs
```

See [packages/mcp/README.md](../../packages/mcp/README.md) for environment variables (`NEXTING_MCP_AGENT`, `NEXTING_MCP_APPROVALS`, `NEXTING_SCHEDULER_HOME`).

## Inspect local work

In a new conversation, ask “Which local sessions are working or waiting for me, including those I started myself?” The lead can call [`nexting_sessions`](../reference/local-sessions.md) without starting a model or contacting a provider for usage. `nexting_status` also shows assignments and quota diagnostics.

## 2. Run your first pledged task

Start a **new** conversation in your lead agent (so it loads the newly registered MCP server and skill) and ask naturally:

1. **Inspect your team and quota:**
   > "Which agents are installed, how much quota is left, and how have they performed on coding tasks?"
2. **Delegate a self-contained task with a pledge:**
   > "Add a `slugify` helper and unit tests in this repo. Hand it to Codex, show me its pledge first, and have another agent review the diff."
3. **Ask for an independent review or second plan:**
   > "Have a different model review my uncommitted changes and point out edge cases."

When work is dispatched:
- The owner states a **pledge** (`make`, `minutes`, `touch`, `given`) before editing files.
- The local scheduler acts as notary, tracking actual changed files and budget.
- Another agent reviews read-only; then your lead agent verifies the final diff and tests.

## 3. Troubleshooting real-world setups

| Symptom | Cause | Fix |
| --- | --- | --- |
| **Codex or Claude is refused with an egress/proxy error** | Multiple active sessions on your machine use different proxy exits, so the scheduler cannot safely guess which proxy to inherit (by design it refuses rather than leaking traffic over the wrong route). | Configure an explicit egress policy for that engine (`npm run computer -- check` shows exact readiness codes), or start your lead session with explicit proxy environment variables in the target directory. |
| **Codex first launch in a brand-new folder feels slow** | Codex builds a fresh session index the first time it runs in a new directory (can take 30–60 seconds). | The scheduler allows up to 180 seconds for initial startup; subsequent runs in the same folder are fast. |
| **Using MCP first, then pairing a phone later** | Both the standalone MCP scheduler and the paired computer bridge share the same default local ledger (`~/.nexting-harness/scheduler`). When you start a paired computer bridge, an idle standalone MCP host hands over cleanly so your prior MCP history and live pledges appear on the phone automatically. | If an active task is currently running inside the standalone MCP host, let it finish (or restart the bridge once idle) so the bridge takes over the shared ledger cleanly. |
| **MCP tools are missing in Claude Code / Codex** | Existing conversations do not reload MCP configs mid-session. | Open a fresh conversation after running `install.sh`. |

## Next steps

- Understand the pledge protocol and when **not** to dispatch: [How It Works](../concepts/how-it-works.md)
- Watch live pledges and approve gates from your phone: [Connect a Phone](connect-phone.md)
