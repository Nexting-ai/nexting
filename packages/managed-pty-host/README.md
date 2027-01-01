# Managed terminal host

Run a local user daemon with a separate state directory.

## Session ownership

Use a dedicated daemon directory per local account and computer. Local and mobile
clients can pass input to an authorized, verified live target. Only a CLI created
by this daemon can be restarted. Closing the original app never changes this rule.

An independent launch requires a local creation receipt and the existing access
and occupancy checks. A receipt requires a new managed launch, a matching process
and its first authenticated native report, with a matching new-only ID or an
engine-issued UUIDv7 dating from that launch. For Claude Code and Codex, the first
session that this process itself has open counts like a report. Engines without
this evidence remain live-only. Metadata, title matches, old resume journals and
idle sessions cannot authorize a second process. Neither can a direct raw CLI
resume, or a new launch with the ID of an existing session. Pi would continue that
session, and Claude Code accepts its ID again in another folder.

Codex can hold a main thread and several internal child threads in one
process. The host keeps all of them visible to occupancy checks. It selects
the main thread only if bounded header reads in the configured profile show a
single, complete parent chain for each child in that process. A missing parent,
cycle, second root, conflicting file or unreadable header leaves the target
ambiguous. Thread relationships do not confer permission to resume a session.

## Optional local lead

The self-hosted daemon keeps its state under `~/.nexting-selfhost`. By default
it has no built-in lead. A local embedder can provide a trusted `LocalLeadProvider`
when constructing the daemon. The host advertises `pa_harness` only when that
provider is present. A client and host must both check before accepting a launch.

Only a root client can request the reserved `next` role. A launch needs a
workspace, separate project and configuration directories, a fresh session and
an explicit permission the selected engine can enforce. Codex supports read-only,
workspace write and full access. Claude supports workspace write and full access.
Pi requires full access. A helper cannot increase the access granted to its owner.
The provider validates its own configuration and prepares engine arguments.
Pass secrets only in lead-specific environment variables. Ordinary terminals,
including reawakened helpers, do not inherit them from the daemon.

## Quick Verification
```sh
npm ci
npm run prepare:pty   # macOS darwin spawn-helper +x
npm run typecheck
npm run build
npm test
```

## CLI Dogfooding
```sh
node dist/cli.js spawn --cols 132 --rows 36 --engine shell -- /bin/zsh -l
node dist/cli.js ls
node dist/cli.js attach <ptyId>    # Ctrl+] detaches while keeping PTY alive
node dist/cli.js observe <ptyId>   # Read-only; never resizes or steals control
node dist/cli.js send <ptyId> "echo hello"
node dist/cli.js read <ptyId>
node dist/cli.js stop <ptyId>
node dist/cli.js shutdown
```

## Publish and discover session titles

A desktop integration can pass its visible rows in sidebar order. Create one
publisher per signed-in account and device. Only a trusted root client can
replace the directory. A title is display metadata, never proof of permission.

```ts
import { SessionDirectoryPublisher, sessionDirectoryScope } from "nexting-managed-pty-host";

const scopeId = sessionDirectoryScope(accountId, deviceId);
const directory = new SessionDirectoryPublisher(scopeId);
directory.update(sidebarRows);
const synced = await directory.flush(rootClient);
```

Call `update` on rename, reorder, archive or session identity change. Flush
after an update and again on reconnect. A failed flush returns false. Keep
the latest snapshot for retry. Clear and discard the publisher on logout.
An empty list publishes a clear operation. Rows include the engine, a stable
conversation, native session or terminal ID, title and absolute workspace
root. Provisional terminal IDs are not resumable native session IDs.

The host exposes filtered status, exact title resolution and bounded session
reads through its client, CLI and MCP. A duplicate or approximate title needs
disambiguation. History and live views still respect the caller's workspace
and ownership. Do not treat a missing transcript as permission to read a
different session.

### Resolve a session before collaborating

Use `resolveNamedSessionTarget` with a scoped client, the current account and
device, and the caller's current engine grants. Supply an exact title or a
user request with a single quoted title. Set the workspace root and member
list when the caller is bound to a workspace. A live lookup is authoritative.
Pass a null client only when the host is known to be offline. Only an exact
workspace alias can then identify a historical member. A failed RPC is never
a reason to retry with broader permissions.

The helper returns a reference and performs no action. Ask for clarification
on ambiguous titles and stop on unavailable or unauthorized results. The
host checks ownership again on wake or send. See the
[collaboration skill](../../skills/nexting-agent-collab/SKILL.md) for CLI examples.
To use it, copy the `skills/nexting-agent-collab` folder into the skills folder of
your agent, for example `~/.claude/skills/` or `~/.codex/skills/`. It works inside
terminals this host started, where `nexting-agent` is on the path.

### Messages between sessions the user opened

A board message is typed into the receiving program and ends with Enter.
Enter would also accept an approval that is open there. When neither session
leads or owns the other, the host therefore types a message only after the
receiving program has reported a state other than `blocked`, and checks again
right before Enter.

- Claude Code and Codex must have reported once, also after a resume. Before
  that they may be asking about a new MCP server or changed hooks.
- A program that never reports its state gets a message only when it runs
  without approvals or was just resumed for that message.
- Otherwise the message waits on the board. The sender is told
  `delivered: false` with a note and does not need to send it again.
- A session that asks before it acts cannot instruct a session beside it that
  runs without approvals.
- Messages from the coordinator, an owner or a helper are not held back.

The host goes by the launch command. It cannot see approvals that are turned
off in a program's own settings or while the program is running.

A session that worked in its own copy of the project is not woken in the
original folder.
