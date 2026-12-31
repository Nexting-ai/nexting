# Managed terminal host

Run a local user daemon with a separate state directory.

## Session ownership

Use a dedicated daemon directory per local account and computer. Local and mobile
clients can pass input to an authorized, verified live target. Only a CLI created
by this daemon can be restarted. Closing the original app never changes this rule.

An independent launch requires a local creation receipt and the existing access
and occupancy checks. A receipt requires a new managed launch, a matching process
and its first authenticated native report, with a matching new-only ID or an
engine-issued UUIDv7 dating from that launch. Engines without this evidence
remain live-only. Metadata, title matches, old resume journals and idle sessions
cannot authorize a second process. Neither can a direct raw CLI resume.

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
[collaboration skill](skills/nexting-agent-collab/SKILL.md) for CLI examples.
