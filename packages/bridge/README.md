# Computer bridge and Agent adapters

The bridge runs on the computer that owns the conversation. When the phone sends a follow-up, the bridge delivers it to the selected native Agent and returns that Agent’s reply. The Agent’s own login and session history stay on the computer.

| Module | Source |
| --- | --- |
| Start and supervise the local bridges | [Desktop bridge entry point](desktop-bridge/src/selfhost-cli.ts) and [child process supervisor](desktop-bridge/src/selfhost-supervisor.ts) |
| Connect a bridge to the chosen relay | [Native bridge entry point](cc-bridge/src/selfhost-cli.ts) and [self-hosted connection settings](cc-bridge/src/selfhost/config.ts) |
| [Session ownership](../../docs/zh/session-ownership.md) | [Creation evidence and independent CLI resume checks](cc-bridge/src/session-ownership.ts) |
| Claude Code | [Claude adapter](cc-bridge/src/engine/claude-adapter.ts) |
| Codex | [Codex adapter](cc-bridge/src/engine/codex-adapter.ts) |
| Cursor | [Cursor implementation](cc-bridge/src/cursor/) |
| Grok Build | [Grok runtime](cc-bridge/src/engine/grok/) |
| Agents using ACP | [ACP bridge](cc-bridge/src/selfhost/acp-bridge.ts) and [engine registry](cc-bridge/src/selfhost/agent-engines.ts) |

The two package names reflect the existing implementation. `cc-bridge` contains several native adapters. Each adapter owns its integration with the upstream Agent, including session discovery and the actions that Agent supports. The [support table](../../docs/reference/compatibility.md) records the evidence for each engine.

The [first-party Nexting Harness](../harness/) has a separate scope.
