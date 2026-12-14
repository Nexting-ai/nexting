# Nexting MCP server

Lets the agent you already use (Claude Code, Codex, or any MCP client) hand work to the other agents installed on your computer through the Nexting scheduler. No account and no server: it talks to a scheduler on the same computer and starts one when none is running.

Install it together with the skill via [`skills/nexting/install.sh`](../../skills/nexting/install.sh), or run the built CLI installer directly:

```sh
npm --prefix packages/harness ci && npm --prefix packages/harness run build
npm --prefix packages/bridge/cc-bridge ci
npm --prefix packages/mcp ci && npm --prefix packages/mcp run build
node packages/mcp/dist/nexting-mcp.mjs install
```

Or register manually:

```sh
claude mcp add --scope user nexting -- node "$PWD/packages/mcp/dist/nexting-mcp.mjs"
codex mcp add nexting -- node "$PWD/packages/mcp/dist/nexting-mcp.mjs"
```

Run `node packages/mcp/dist/nexting-mcp.mjs uninstall` with the original CLI profiles to remove installer-managed registrations and unchanged files. Remove manual registrations with the corresponding client. See [upgrade and uninstall](../../docs/getting-started/quickstart-scheduler.md).

`npm --prefix packages/mcp run package` packs the skill and the built files into `packages/mcp/dist/nexting-skill.tar.gz`; unpacked anywhere, its `nexting/install.sh` installs without building.

The build writes three files into `packages/mcp/dist/` that run with nothing but Node 22.13+ beside them: `nexting-mcp.mjs` (the MCP server), `nexting-scheduler-host.mjs` and `nexting-scheduler-core.mjs` (the scheduler it starts on demand; it exits ten minutes after the last work and the last client are gone).

## Tools

| Tool | What it does |
| --- | --- |
| `nexting_status` | The agents on this computer (installed, quota left, pledge record), work in hand, live pledges; or one piece of work in full |
| `nexting_sessions` | [Read recent local session activity](../../docs/reference/local-sessions.md) across engines, including independently started work |
| `nexting_dispatch` | Hand a self-contained task to another agent. The owner plans and pledges before it starts |
| `nexting_go` | Start work that was planned with `review_plan_first` |
| `nexting_wait` | Hold until work is done, failed, or waiting for a person |
| `nexting_follow_up` | Say what is still wrong after work finished |
| `nexting_give` | Hand the work to a different agent |
| `nexting_cancel` | Stop it |
| `nexting_pledge` | State, revise, keep or drop the calling agent's own pledge |
| `nexting_answer` | Pass on the user's answer to a request that stopped the work |
| `nexting_rate` | Record whether the right agent got the work |

The calling agent decides who does the work; the scheduler supplies the facts and keeps the record. An agent that was itself started by the scheduler cannot dispatch further.

When a paired computer bridge is running, the MCP server uses its scheduler, so the phone shows the same work live. When no paired bridge is running, it starts the standalone host with its ledger in `~/.nexting-harness/scheduler`; when you pair a phone later on the same computer, the paired bridge takes over that same ledger so prior work and pledges appear on your phone automatically.

## Check a subscription

The lead can call `nexting_status` with `{"refresh":true}` or `{"refresh":true,"engine":"kimi"}`. From a built checkout, run `node packages/mcp/dist/nexting-mcp.mjs status --refresh kimi`. Omit the engine to request a check for every enabled, installed agent. Neither path sends a model prompt. A native CLI may renew its login. A provider cooldown still applies.

Read `account_state`, `subscription_state` and `quota_freshness` separately. An identified login has a host-local `account_ref` and an evidence source. A numeric tier, a billing model or an API balance alone cannot establish a plan. An unavailable profile may set `subscription_issue` while usage remains current.

Read the [account and usage fields](../../docs/reference/local-sessions.md) before treating a number as available for work. Missing plan, purchase channel, automatic renewal or renewal date means the source supplied no usable evidence. A window reset only applies to that allowance.

Send back the complete `gate` from work details with `nexting_answer`. For a budget decision this includes the spend so far, current cap and proposed cap. When the gate changes, show the new request to the user before answering.

## Settings

| Variable | Meaning |
| --- | --- |
| `NEXTING_MCP_AGENT` | The name this agent signs decisions and pledges with. Default: the name the MCP client reports |
| `NEXTING_MCP_APPROVALS=off` | Leave out `nexting_answer`; the person answers on the phone |
| `NEXTING_SCHEDULER_HOME` | Where the standalone scheduler keeps its ledger. Default `~/.nexting-harness` |
| `NEXTING_SCHEDULER_HOST` | Path of the scheduler host program. Default: next to the server file |

## Verified

- The tools against a real scheduler runtime with stand-in agents: dispatch to a named owner, pledge, run, independent review, result; plan first then go; a tool request and a scheduler gate each answered only with the request as shown; own pledge with clash and close; no re-dispatch from a step the scheduler started (`packages/mcp/test`).
- The built files on macOS: the server starts the host, reads the installed agents and their quota, records a pledge, and the host removes its endpoint and lock when stopped. The packed archive installs and runs without building.
- Real agents on macOS, through the built MCP server: a small coding task dispatched to Codex as the named owner. Codex planned it, pledged five minutes on two files, wrote the function and its tests and ran them; Grok Build reviewed it read-only and passed it; the pledge was recorded as kept with no breach. 211 seconds and about 145,000 tokens in total. The result was then checked by hand (tests rerun, untouched files compared).
- Linux, Node 24, isolated profiles with Claude Code and Codex CLIs. The packed installer registers both clients, updates the installation and removes managed files. It preserves edited files and refuses conflicting registrations.

Live agent runs on Linux, Windows and other owner/reviewer combinations remain unverified.
