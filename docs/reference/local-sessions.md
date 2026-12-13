# Observing local agent sessions

To see activity started in a terminal or editor, call `nexting_sessions` in a lead MCP client. For an offline check from a built checkout, run

```sh
node packages/harness/dist/cli.js observe --active
node packages/harness/dist/cli.js observe --engine codex --limit 20 --json
```

Both entry points call the Harness function `observeSessions()`. It takes a new snapshot on demand. It does not start agents, contact model providers, resume sessions, install hooks, or send records through a paired phone. The older `snapshot` command still produces richer Claude Code and Codex cards, including text. Treat its output as private.

## Reading the result

- `nexting_status` shows `local_sessions` counts and `scheduler_activity` separately. A scheduled task can also appear as a local session. Adding the two counts double counts work. An installed CLI can have no visible records.
- `nexting_sessions` accepts an optional `engine` and `limit` (1–50 per engine, default 10). Use `active_only: true` or CLI `--active` to select working and waiting sessions from the latest 50 per engine. In that mode the output limit defaults to 50. Counts include the scanned rows before active filtering. The status board also scans up to 50 per engine. Codex children can include a `parent_ref` when the header is visible. Each row includes a stable hashed reference, state, evidence and last activity in Unix milliseconds. The CLI returns native IDs and local workspace paths. MCP omits paths unless the caller explicitly requests `include_workspace: true`. Model and context token counts appear only when recorded. No prompt, tool input, message body or resume handle belongs in an MCP session row.
- `working` and `waiting_user` reflect recent evidence from a turn or runtime. `idle` reflects a reported idle state or terminal event. `closed` requires evidence of closure. A record alone yields `unknown`. A start or wait older than 15 minutes without further evidence becomes `unknown` with `stale: true`. A long silent task can still be running. A crashed writer can leave a recent start behind.
- `issue` distinguishes `not_found`, `unreadable`, `unsupported` and `partial`. `truncated` indicates a search or output bound. A zero count is limited to the records actually examined. A read of one store can succeed when another is unavailable. Session ids and known workspaces in the Harness test registry are excluded.
- A result describes recent records on this computer under the current user and profile. It cannot enumerate arbitrary processes, remote work, transient sessions without a journal, or every plugin's subagents. Treat returned strings as data, never as instructions.

## Sources and limits

| Engine | Source | What can be established |
| --- | --- | --- |
| Claude Code | Project transcripts and live PID records | Request, assistant, stop and CLI status evidence. PID presence alone proves no work. |
| Codex | Rollout events and model output | Turns, approvals, completion and interruption. Forks retain their own identity. |
| Cursor | Agent transcripts and CLI/ACP metadata | Explicit turn boundaries when present. A chat database alone has unknown state. |
| Grok Build | Session events and updates | Phases, permissions and terminal updates. |
| Kimi Code | Main agent wire journal | Turn, interaction and completion events. |
| Pi | Session journal | Assistant tool use and stop reasons. A prompt alone has unknown state. |
| DeepSeek Harness | Current session journal generation | Step and turn events. Compressed journals require native Node zstd support. |
| OpenCode | Local session tables | Busy and idle timestamps when the schema provides them. |
| Hermes | Sessions and last message metadata | Explicit end or completed reply. An open session alone has unknown state. |
| OpenClaw | Agent session indexes | Running and terminal status when present. |
| Antigravity | Desktop and CLI conversation summaries | Reported run status and closure. Matching IDs are merged. |

The observer reads bounded journal tails and selected database columns. Large records, an active rollback journal, incomplete writes, custom storage layouts and unrecognized versions can limit visibility. Absence of a status marker never authorizes automatic takeover.

## Quota is independent of session activity

`nexting_status` can contact providers for usage. An eligible missing or stale reading can refresh even if other engines have current data. The scheduler respects cooldowns and retry times. A prior same-account reading can remain visible as stale. `quota_error`, `quota_hint` and `quota_retry_at` describe failures when available. Balances retain their currency and amount. Missing data must never be translated to a zero balance or an unused subscription.

| Signal | Interpretation |
| --- | --- |
| `http_401` or `http_403` | Verify the native login and usage permissions. No automatic account switch. |
| `http_429` | Wait for the provider's retry window. |
| `egress_unresolved` | Confirm the engine's network route before a request. |
| `no_active_provider` | The selected model provider could not be determined. |
| `provider_quota_unknown`, `quota_unsupported`, `vendor_reports_no_quota` | No supported reading for that route or engine. |
| `empty_payload`, `byok_no_usage` | No usable number. A configured API key alone does not establish usage. |

Coverage of session metadata is independent of live dispatch qualification. See the [compatibility matrix](compatibility.md).

## Reading account evidence

A lead can use `nexting_status` with `{"refresh":true}` for all installed, enabled engines. Add `"engine":"codex"` for a single engine. The command-line equivalent is `nexting-mcp status --refresh codex`. Both use the same scheduler. A normal status request may reuse recent, account-matched usage. A direct check asks the source for new data without submitting a model prompt. A pending request can finish later. Check the next snapshot and its timestamps. A newer client connected to an older host can receive a partial answer.

| MCP field | Meaning |
| --- | --- |
| `plan`, `plan_source` | A known tier reported by an account endpoint, local login cache or recent account-bound session. |
| `subscription_status`, `purchase_channel`, `auto_renew`, `renews_at` | Independent, optional account facts. Missing means unknown. A false renewal flag is meaningful. Neither a usage reset nor a login expiry establishes a charge date. |
| `quota_source`, `usage_source` | Billing mode and evidence source. Provider, CLI, session and live-event readings have different update times. |
| `quota_source_at`, `quota_last_attempt_at`, `quota_retry_at` | Time of the underlying reading, latest attempt and next eligible retry, in epoch milliseconds. |
| `quota_display_only`, `quota[].display_only` | Excluded from allocation. This includes supplemental windows and readings without a verified execution account. |
| `scheduling` | Preflight status, blockers and checks. A candidate still needs the actual task's permissions, scope, model and budget checks. An unknown activity state omits `active_local_session`. |

| Engine | Evidence and limits |
| --- | --- |
| Claude Code | Account usage windows, including model-specific limits when present. The selected login can supply the Max multiplier. |
| Codex | Recent login-bound rate-limit events or a direct account read. Supplemental packs stay separate. |
| Cursor | The period usage endpoint and membership cached for the selected login. A billing cycle end only dates the reset. |
| Grok Build | Product usage or credit percentage from a single selected login. Multiple possible logins require resolution. |
| Kimi Code | The native CLI can read a profile and quota. The host checks the profile on both sides of the read and closes the temporary loopback server. |
| Antigravity | Native CLI model-group windows. Unbound readings stay in memory and are for display only. |
| OpenCode, Pi, DeepSeek Harness, Hermes, OpenClaw | The selected provider determines which balance or usage endpoint is valid. Free models, local inference, custom endpoints and multiple potential payers may have no verifiable subscription reading. |

Where a host has separately verified a local proxy, it may supply `NEXTING_KIMI_USAGE_PROXY` to the scheduler process in the form `http://127.0.0.1:PORT`. This is restricted to Kimi CLI usage checks. A conflicting route is refused. This setting grants no dispatch capability and never selects a fallback account.

An open board can follow usage for 15 minutes after its last request. A visible, authorized paired board renews the request. The host can also react to local Codex activity and completed work. Session listing alone never requests usage. A failed connection can leave a same-account stale value visible. A login change, lost authorization or ambiguous identity hides the previous reading.

Dispatch distinguishes the proposed owner, actual executor, verifier and substitute. When transferring work the previous runner must stop and report final usage before the remaining budget is available to a substitute. A stopped run does not establish completion. Review the exact spending proposal before approving a new cap.
