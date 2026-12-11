# How Nexting Differs

There are several strong open-source tools around coding agents. This page explains where Nexting overlaps with them and where it makes a different trade-off, so you can pick the right tool (or combine them). Notes on other projects come from reading their repositories in December 2026; check their repos for recent changes.

## Four categories of tools

| Category | What it focuses on | Examples |
| --- | --- | --- |
| **Multi-agent workbench** | Open several agents side by side (often one git worktree each) and steer each yourself | Orca, T3 Code, Paseo |
| **Remote control** | Watch and continue an agent session from your phone | Happy, Hapi, workbench companion apps |
| **Agent-to-agent delegation** | Your lead agent asks another installed agent for a plan, review, or implementation | `agent-cast` |
| **Event automation hub** | Schedules, issues, or alerts trigger an agent by rule and ping you on chat cards when unsure | Agent Autoloop |

Nexting focuses on **agent-to-agent delegation with accountability** (pledges, notary accounting, quota & real end-to-end cost facts, independent review) and pairs it with **end-to-end encrypted phone supervision**.

## Delegation: `agent-cast` vs. Nexting

| Dimension | `agent-cast` | Nexting |
| --- | --- | --- |
| Lead agent calls another installed agent | Yes | Yes |
| Commitment before work starts | None; reports when finished | **Pledge**: what will be true, by when, which files |
| How the worker is chosen | Named by you or static scene list | Named by you, or chosen by lead from live facts (quota, busy state, per-kind first-pass rate, end-to-end cost, pledge record) |
| Quota awareness | Not tracked | Reads each agent's local account windows; can wait for refill |
| Concurrent tasks in one repo | Independent calls | Shared board; detects overlapping `touch` files and tracks pledge dependencies (`given`) |
| Independent verification | Lead verifies | Different agent reviews read-only, then lead verifies |
| Human approval gates | Not applicable | Stops on budget cap, out-of-scope files, tool permissions, external actions |
| Visibility | Inside the terminal session | Inside the terminal session **and** on a paired phone |
| Runtime footprint | Lightweight Python skill folder | Node.js 22+ MCP server + local scheduler daemon |

`agent-cast` is lighter and faster for a quick one-off second opinion; its structured scene templates are well designed and inspired our scene outlines in `skills/nexting/scenes/`. Nexting pays off when tasks are longer, run in parallel, cross quota boundaries, or need scope and completion guarantees.

## Phone connection: Orca / T3 Code / Happy vs. Nexting

| Dimension | Orca | T3 Code | Nexting (Open Source) |
| --- | --- | --- | --- |
| Relay placement | Operator-hosted relay carries all traffic | Operator bootstrap + per-computer Cloudflare Tunnel | **Both paths supported:** self-hosted VPS/Tailscale relay **or** local relay + Cloudflare Tunnel bootstrap (`packages/connect/`) where conversation data stays E2EE and never passes through the bootstrap service |
| Reconnect across restarts | Stable hosted URL | Stable tunnel hostname | Stable hostname via `packages/connect/` or self-hosted domain |
| Account required for local scheduling | N/A | Account for Connect | **No account** for local scheduling or self-hosted phone pairing |

## What Nexting does not try to be

- **Not a terminal multiplexer or multi-pane workbench.** Keep using Claude Code, Codex, Cursor, or your favorite editor; Nexting runs behind it.
- **Not a webhook/cron automation hub.** Nothing here triggers agents from GitHub webhooks or schedules today—tools like Agent Autoloop focus on that well.
- **Not a model proxy or API router.** Agents run under their own native logins and configurations unless you explicitly opt into BYOK routes.

## Honest note on cost

Planning, pledging, and independent review add extra model calls, so for a small task one agent would get right on the first try, routing through the full scheduler takes longer than doing it directly. What we have benchmarked and published so far focuses on multi-turn session routing (`resume_hot` vs `open_new` and quota fallback), documented in [Benchmarks](../reference/benchmarks.md). Full end-to-end pledge-and-review benchmarks on harder real tasks are in progress and tracked openly.
