# The local door (draft 0)

How a program on the same computer (an MCP server an agent starts, a command-line tool) reaches the scheduler. The paired phone uses a different, end-to-end encrypted channel; both reach the same scheduler and see the same snapshot.

The reference implementation is [`packages/bridge/cc-bridge/src/selfhost/scheduler-local.ts`](../packages/bridge/cc-bridge/src/selfhost/scheduler-local.ts) (server) and [`scheduler-local-client.ts`](../packages/bridge/cc-bridge/src/selfhost/scheduler-local-client.ts) (client).

## Finding the scheduler

The scheduler that currently answers writes an endpoint file:

- default path `~/.nexting-harness/scheduler-endpoint.json`;
- `NEXTING_SCHEDULER_HOME` moves the folder, `NEXTING_SCHEDULER_ENDPOINT` names the file directly, and the value `off` turns the door off;
- the folder is readable by the user only (`0700`), the file `0600`, written by rename.

```json
{"version": 1, "pid": 4242, "socket": "/Users/me/.nexting-harness/run/s-4242-1a2b3c4d.sock", "token": "<64 hex chars>", "owner": "local", "startedAt": 1765000000000}
```

`owner` is `bridge` when the paired computer bridge runs the scheduler (the phone shows the same work) and `local` for the standalone host. A client treats the file as stale when `pid` is not a running process.

There is one answering scheduler per user. When a bridge starts while a standalone host is running, the bridge takes the endpoint file; the host finishes what it has in hand, refuses new work with `scheduler_moved`, and exits. A client that gets `scheduler_moved` reads the endpoint file again.

## Transport

- A Unix domain socket (mode `0600`) or, on Windows, a named pipe. Windows support is written and not yet verified on a Windows computer.
- One JSON object per line, UTF-8, in each direction. A line longer than 1 MiB ends the connection.
- The first line from the client must be `{"op": "hello", "token": "<token from the endpoint file>", "client": "<name>"}`. Anything else, or a wrong token, ends the connection without a reply. The server answers `{"ok": true, "version": 1, "owner": "local", "pid": 4242}`.
- Every later request carries `op` and an `id`; the reply repeats the `id` and has `ok`, and `error` when `ok` is false.

## Requests

| `op` | Fields | Reply |
| --- | --- | --- |
| `snapshot` | `workId?`, `verifyAccounts?` | `snapshot`, `stamp` (a fingerprint of the board, or of that one piece of work) |
| `wait` | `workId?`, `stamp`, `timeoutMs` (≤ 120000) | Holds until the fingerprint differs from `stamp` or time is up: `snapshot`, `stamp`, `changed` |
| `refresh_due` | `engines` (1–11 known engine IDs) | Refresh eligible quota readings, respecting cooldowns and backoff. Returns `ok`. Older hosts may return `unknown_op`. |
| `agents` | `readiness?`, `followUsage?` | `agents: [{ id, name, installed, routeReady? }]` |
| `dispatch` | `text`, `cwd?`, `prefer?` (agent ids), `budget?`, `decidedBy?` | `workId`. With one agent in `prefer` and `decidedBy`, the record shows that the caller chose the owner. |
| `dispatch_for_review` | Same as `dispatch` | `workId`. Wait for explicit `scheduler_work_go` even in automatic mode. An older host returns `unknown_op`. Never retry as `dispatch`. |
| `pledge_make` | `who`, `make`, `minutes`, `cwd?`, `touch?`, `given?` | `pledge`, `clashes` (live pledges touching the same files) |
| `command` | `command`: one scheduler command without `requestId` | `ok`, `workId?` |
| `approve` | `workId`, `stepId`, `decision` (`allow` \| `deny`), `expected` | `ok` |

`command` takes the same commands as the phone channel: `scheduler_work_go`, `scheduler_work_cancel`, `scheduler_work_followup`, `scheduler_work_give`, `scheduler_work_rate`, `scheduler_work_retry`, `scheduler_work_verdict`, `scheduler_review_recheck`, `scheduler_pledge_revise`, `scheduler_pledge_keep`, `scheduler_pledge_drop`, `scheduler_set_mode`, `scheduler_set_prefs`, `scheduler_set_picked`, `scheduler_tide_refresh`. Their fields are defined in `scheduler-protocol.ts`. An approval sent through `command` is refused (`use_approve`).

## Account and usage requests

`snapshot` with `verifyAccounts: true` rechecks locally selected accounts before returning cached readings. `agents` with `readiness: true` requests an execution route check for installed engines that use one. `followUsage: true` on `agents` starts or renews interest in usage updates for 15 minutes. Disabled engines are excluded. Account scope fingerprints and native credentials stay on the host.

For a direct check send `command` with `{"type":"scheduler_tide_refresh","engines":["codex"]}`. The host still honors provider backoff. Older hosts can omit readiness and membership fields. On paired connections, send `followUsage` on `scheduler_get_snapshot` and `concurrent` on `scheduler_tide_refresh` only after the host advertises `supportsUsageUpdates`. A refresh may finish after an approval.

## Answering a waiting request

Work stops for a person in two cases: a gate step the scheduler raised (budget, files outside the agreed scope, a dependency, a repeated failure), or a tool asking permission. Both appear in the snapshot as steps with status `you`.

`approve` must repeat what the approver saw, in `expected`:

- For a gate step repeat `reason`, `outside` and `scope` as shown.
- For a budget gate also repeat the full `budgetProposal` under `expected.budget`, with `used`, `current` and `proposed` in tokens. A missing, changed or truncated proposal cannot authorize a raise.
- For a tool request repeat `scope` and `toolBrief` as shown.

The server compares `expected` with the request as it stands at that moment and refuses when they differ (`approval_snapshot_stale_or_truncated`). An answer therefore applies only to the request that was shown.

Denying a task gate cancels that task. Denying a tool request refuses only that tool operation.

A tool request lives for 120 seconds and only while someone can answer: a phone on the paired channel or a client on the local door. With nobody there it is refused at once.

## Who may connect

Anything that can read the endpoint file, which the file permissions limit to the user's own programs. The door gives those programs what the user has on the phone: starting work, cancelling it, answering requests. It is not a boundary against code the user runs.

A process the scheduler started carries `NEXTING_SCHEDULER_STEP=1` in its environment. A tool running inside such a process must not dispatch further; the reference MCP server also checks whether the scheduler is one of its ancestor processes, for agent programs that do not pass their environment on.

## Changes

- Draft 0: first written description of the implemented behaviour.
