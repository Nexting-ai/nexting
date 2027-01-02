# Nexting Agent Harness

`@nexting/agent-harness` is the standalone scheduling, session-state, dispatch, token-budget, and local tool-execution package for Nexting Agent Control. It builds and runs independently from source using an operator-supplied OpenAI-compatible model endpoint with zero commercial account or managed gateway dependencies.

## 3-Minute Quickstart

**1. Build standalone** (Node.js 22.13+ or 24+):

```sh
npm --prefix packages/harness ci && npm --prefix packages/harness run build
```

**2. Run a workspace task against local Ollama or any OpenAI-compatible endpoint** (or set `OPENAI_BASE_URL` / `OPENAI_MODEL` / `OPENAI_API_KEY`):

```sh
mkdir -p "$HOME/harness-demo"
node packages/harness/dist/cli.js run \
  --workspace "$HOME/harness-demo" \
  --prompt "Create hello.md with a two-line summary of this workspace." \
  --base-url http://127.0.0.1:11434/v1 \
  --model qwen2.5-coder:14b \
  --max-tokens 50000 \
  --ledger "$HOME/.nexting-harness/demo-ledger.jsonl"
```

**3. Verify the five deterministic red lines offline** (no model or network needed):

```sh
node packages/harness/dist/cli.js bench run \
  --tasks packages/harness/test/fixtures/bench-tasks/demo-3.json \
  --out "$HOME/.nexting-harness/bench-demo" \
  --engine simulated --approve

node packages/harness/dist/cli.js redlines --run "$HOME/.nexting-harness/bench-demo/next"
```

All five checks print `0` and exit `0`. For real-engine benchmark results and local reproduction, see [Benchmarks](../../docs/reference/benchmarks.md). To connect your computer's native CLIs to a browser or iPhone without a public server, see the [Tailscale Quickstart](../../docs/getting-started/connect-phone.md).

## Capabilities

- **Event-Sourced Scheduling Core (`SchedulerKernel`, `Ledger`, `Tide`, `allocate`, `verifyStep`)**: Multi-step planning, blind non-owner review, workspace scope enforcement, quota shadow-pricing, and crash-safe JSONL replay.
- **Event-Driven Session Snapshots (`SessionSnapshotStore`, `SessionSnapshotReader`)**: Tracks `SessionCard` lifecycles (`working`, `waiting_user`, `idle_open`, `closed_recoverable`, `archived`), plain and git-backed workspaces, deterministic noise filtering, touched files, and prompt-cache warmth (`hot` / `cold`) without polling timers or model calls. Lifecycle only moves on real events: process exit keeps a card `closed_recoverable`; only a user archive (`archived`) or a deleted native record (`native_record_removed`) archives it. Optional `journalPath` keeps cards across restarts (append-only JSONL replay); `testRoots` and `testRegistryPath` exclude test sessions by start directory or session id. `createSessionSnapshotReader` is the frozen get/list view shared by scheduler and UI.
- **Native Lifecycle Mappers (`mapClaudeCodeHookPayload`, `createCodexRolloutMapper`, `mapCodexRollout`)**: Turn Claude Code hook payloads and Codex rollout rows into `SessionLifecycleEvent`s. `packages/harness/test/lifecycle-real-cli.test.ts` checks them against brand-new real CLI sessions when `HARNESS_REAL_CLI=1`; it is skipped by default.
- **Native Session Records (`readNativeSessionCard`, `readClaudeCodeSession`, `readCodexSession`, `attributeShellChanges`)**: Streams Claude Code (`~/.claude/projects/<dir>/<id>.jsonl`) and Codex (`~/.codex/sessions/**/rollout-*.jsonl`) records read-only into `SessionSnapshotStore` events. A turn is a human prompt that reached the model (tool results, injected context, notifications, skills text, images and local commands never count as human words); `contextTokens` is the prompt size of the latest model request (Claude: input + cache read + cache creation; Codex: `last_token_usage.input_tokens`, which includes cached input); `lastActivityAt` is the latest model request or response. Files edited by editing tools always belong to the session, shell commands contribute only the files they name as write targets, and other directory changes are attributed only to the sole session working in that directory during the turn, otherwise listed as `ambiguousFiles` with every candidate session.
- **Deterministic Dispatch Decisions (`DispatchDecisionEngine`)**: Ranks up to five candidate sessions by workspace/file/keyword affinity, estimates `resume_hot`, `resume_cold`, and `open_new` token costs, enforces idle-only admission (`working` and `waiting_user` sessions queue without interruption), attaches provenance banners, and surfaces `target_unavailable` or `delivery_uncertain` without silent engine substitution.
- **Task Token Ledger & Quota Preservation (`TaskBudgetController`, `TaskTokenLedger`)**: Deduplicates receipts across execution, scheduler, and verification categories, gates pre-request input budgets, caps outbound `max_tokens` to remaining budget, halts tasks at configurable `maxTokens` ceilings (`budget_exceeded`), and preserves the last valid provider quota snapshot on transient refresh failures.
- **Native Usage Reconciliation & Quota States (`parseClaudeTranscriptUsage`, `parseCodexRolloutUsage`, `reconcileTaskUsage`, `observeStepEvent`)**: Reads the usage Claude Code writes in its transcript JSONL (one count per `message.id`) and Codex writes in rollout `token_count` events (increments of cumulative totals), compares a task's ledger receipts against them per native session with a 5% tolerance, and updates quota only from events that arrive with model replies (no polling). Quota states are `fresh`, `stale` (last valid value kept with its time and reason), `unknown`, or `unsupported` for engines whose vendor exposes no quota data; a halted task carries a user-facing stop sentence (`budgetStopMessage`).
- **Operator-Supplied Model Runner & CLI (`OperatorModelClient`, `runOperatorTask`, `nexting-harness`)**: Executes multi-turn file tools (`list_dir`, `read_file`, `write_file`) confined inside the canonical workspace directory with step-by-step non-symlink ancestor checks and `O_NOFOLLOW` regular-file verification. Shell execution (`run_command`) is disabled by default (`allowShell: false`); when opted in (`--allow-shell`), macOS enforces a `/usr/bin/sandbox-exec` Seatbelt profile restricting file writes to the canonical workspace directory (plus `/dev/null` and `/dev/tty`), while non-macOS hosts without a custom `sandboxCommand` wrapper refuse `run_command` (`shell_sandbox_unavailable`) unless `--allow-unsandboxed-shell` (`allowUnsandboxedShell: true`) is explicitly set.

## Read-only session availability

A host can use `createPerceptionObserver(scope)` to compare authorized sessions before deciding which ones to review. The observer runs in memory. It opens no files or sockets, starts no timers, makes no model calls and never queues or sends work. The existing scheduler remains independent.

| Engine | Maximum eligibility for review |
| --- | --- |
| Claude Code, Codex | Automatic with a complete view, or explicitly selected with independent idle evidence |
| Cursor, Grok Build | Explicit target only, still requires independent idle evidence |
| OpenCode, Kimi Code, Hermes, OpenClaw, DeepSeek Harness, Pi, Antigravity | Observation only |

Capture the account, project, authorization revision and the exact device, engine login and connection epoch with each sample. The host owns authorization, the original evidence timestamps in milliseconds, the expiry times, operation support and a one-to-one map of native IDs to opaque session references. For a bounded local report, pass the authorized absolute workspace and the map to `localPerceptionFrame`. Neither a directory entry nor a foreground window proves availability.

```ts
import { createPerceptionObserver, diffPerception, localPerceptionFrame } from "@nexting/agent-harness";

const observer = createPerceptionObserver(scope);
const frame = localPerceptionFrame(scope, host, report, now);
if (frame) observer.apply(frame, now);
const initial = observer.read({ now });
const first = diffPerception(undefined, initial);
const later = observer.read({ now: nextTime, pinned: target });
const changes = diffPerception(initial, later);
```

- Use `replaceScope` immediately when grants, logins or connections change. Drop the observer on logout. Treat a reset as a replacement of the entire previous view.
- Sequence frames per binding. Start with a snapshot. A complete online snapshot supersedes omitted rows. A delta removes only explicit IDs. A missing revision invalidates the view, even for a pinned target, until a complete, unexpired online snapshot arrives. Check the return value of `apply` explicitly. It distinguishes `accepted`, `rejected` (wrong scope or invalid time), `duplicate`, `outdated` and `gap`. Read after a gap to withdraw stale candidates.
- Read again at decision time. The clock never moves backwards. A heartbeat cannot refresh an old turn. After a connection expires, a retained idle sample from before expiry no longer qualifies. A session can be idle and still be excluded. Use the candidate set for eligibility. Only semantic changes appear in the diff. Use the snapshot for current timestamps and expiry.
- An unresolved account, unknown operation support or an expired session excludes the target. Known zero quota blocks review. During a sequence gap, a valid quota reading can tighten a limit but cannot grant or extend positive quota. Overlapping zero readings during a gap block until both expire or a newer usable positive reading arrives after resync. A requested minimum requires a current, usable quota for the same login.
- Pass the verified original work ID, target and receipt status as `attempt` after a handoff. This suppresses all candidates for that query and returns the next check. The observer cannot prove delivery or authorize retries.

Run the synthetic pairs with `npm --prefix packages/harness test -- test/perception-pairs.test.ts`. In `packages/harness`, run `node --import tsx test/bench/perception-profile.ts 30` for three short paired idle samples and local latency measurements. These measure in-process work only.

## Standalone Build & Test

```sh
npm --prefix packages/harness ci
npm --prefix packages/harness run build
npm --prefix packages/harness test
```

## Running a Task with Your Own Model

Supply an OpenAI-compatible endpoint via CLI flags or environment variables (`HARNESS_MODEL_BASE_URL` / `OPENAI_BASE_URL`, `HARNESS_MODEL_NAME` / `OPENAI_MODEL`, and optional `HARNESS_MODEL_API_KEY` / `OPENAI_API_KEY`):

```sh
node packages/harness/dist/cli.js run \
  --workspace /path/to/workspace \
  --prompt "Summarize src/ and write docs/overview.md" \
  --base-url http://127.0.0.1:11434/v1 \
  --model qwen2.5-coder:14b \
  --max-tokens 50000 \
  --ledger /path/to/ledger.jsonl
```

The CLI prints a structured JSON summary containing `status`, `finalText`, verified workspace `artifacts` (relative path, absolute path, byte size, and streaming SHA-256), `artifactsComplete`, `toolCalls`, `usage`, and `taskLedger`, exiting non-zero whenever `status !== "completed"`.

To spot-check cards for the newest local Claude Code and Codex sessions (read-only, prints to stdout):

```sh
node packages/harness/dist/cli.js snapshot --limit 10
```

### Test session registry

A session is left out of snapshots when it started at or below a registered test root, or its id is registered. Each machine keeps one registry at `~/.nexting-harness/test-sessions.json` (override with `NEXTING_HARNESS_TEST_REGISTRY`):

```json
{ "roots": ["/private/var/folders/.../T/harness-real-codex-abc123"], "sessionIds": ["019a..."] }
```

A JSON array of ids or one id per line (`#` comments) is still read. `registerTestSessions(file, { roots, sessionIds })` adds entries under a lock with an atomic rename and never removes existing ones; it refuses to overwrite an unreadable file. `snapshot` and `readNativeSessionCard` apply this registry by default (`--test-registry <file>` picks another file, `--no-test-registry` / `testRegistryPath: null` turns it off for debugging). A missing or unreadable registry excludes nothing and `snapshot` says so on stderr; a long-lived `SessionSnapshotStore` keeps the last readable version. The opt-in real-CLI test (`HARNESS_REAL_CLI=1`) registers its temp roots and every session id it creates, and removes the empty `~/.claude/projects/<temp-dir>` folder Claude Code leaves behind.

## Local API keys on macOS

Run the key commands on the computer running the scheduler bridge. Use a short account name such as `personal` or `work`. The terminal hides the key while you enter it.

```sh
node packages/harness/dist/cli.js byok set deepseek/personal
node packages/harness/dist/cli.js byok bind dsh deepseek/personal --model deepseek-v4-flash
node packages/harness/dist/cli.js byok list
```

The bridge uses that account for the agent's next dispatch. The Scheduler panel shows the account name and available readings. Use **Refresh quotas** for a manual reading. DeepSeek, Moonshot and Anubis Router show their original currencies. Kimi Code and OpenCode Go use their usage windows when the selected account reports them.

| Agent | Provider IDs |
| --- | --- |
| Claude Code | `anthropic` |
| Codex | `openai` |
| Cursor | `cursor` |
| Grok Build | `xai` |
| Kimi Code | `kimi-code`, `moonshot` |
| OpenCode, Pi | `anthropic`, `openai`, `xai`, `kimi-code`, `moonshot`, `deepseek`, `google`, `openrouter`, `anubis-router`, `opencode-go`, `compatible` |
| DSH | `deepseek`, `anthropic`, `openai`, `xai`, `kimi-code`, `moonshot`, `openrouter`, `anubis-router`, `compatible` |

Supply `--model` when binding Kimi Code, OpenCode, Pi, or DSH. To use the same account in two agents, bind both to the same `provider/account`. For a Moonshot international account, add `--base-url https://api.moonshot.ai/v1` when running `byok set`. For a custom OpenAI-compatible endpoint, use `compatible` and provide its exact HTTPS base URL, or a loopback HTTP URL for a local model.

Run `byok set` again for the same account to rotate its key. `byok remove <provider>/<account>` deletes the key and leaves its binding pending. To return to the agent's native login, run `byok unbind <agent>`. The scheduler requests that you fix a missing or rejected key before retrying the task. Managed runs use a temporary profile with restricted tool permissions. The Keychain holds the keys. The account list and bindings under `~/.nexting-harness/byok` contain account metadata.

The standalone Harness uses the same Keychain for OpenAI-compatible providers. `--credential` uses the account's saved endpoint.

```sh
node packages/harness/dist/cli.js byok set compatible/local --base-url http://127.0.0.1:11434/v1
node packages/harness/dist/cli.js run --workspace /path/to/workspace --prompt "Summarize src/" \
  --model qwen2.5-coder:14b --credential compatible/local
```

## Benchmark Run Artifacts & Red Lines

`node packages/harness/dist/cli.js redlines --run <dir> [--json] [--require-vendor-usage]` runs five deterministic checks over a finished run and prints one Chinese line per red line (`红线 1 重复派单或重复汇报：0`). It exits `0` when all five are 0, `1` on any violation (or, with `--require-vendor-usage`, any task without vendor usage), and `2` for usage or artifact errors. The same checks are exported as `loadRunArtifacts` and `checkRedLines`.

A run directory holds one JSON object per line in each `.jsonl` file. The four JSONL files must exist (they may be empty); unknown fields are ignored and malformed records fail loudly with `file:line`.

| File | Records |
| --- | --- |
| `dispatches.jsonl` | `DispatchRecord` fields `dispatchId, taskId, createdAt, engine, selectedSessionId, status`, plus `computerId?`, `requestId?`, and for a re-dispatch `redispatchOf` and `userVisible: true`. Re-emit a record when its status changes; the last line per `dispatchId` wins. |
| `deliveries.jsonl` | What a native session actually received: `deliveryId?, dispatchId, taskId, requestId?, sessionId, engine, computerId?, at`. |
| `task-events.jsonl` | `{"type":"task.status", taskId, status, at}` (status shown to the user; `completed` means done), `{"type":"task.report", taskId, reportId, at}` (final summary), `{"type":"execution.receipt", taskId, dispatchId, sessionId, engine, computerId?, outcome: "success"\|"failed"\|"cancelled", at}` (terminal receipt from the executing engine). |
| `budget.jsonl` | The harness `Ledger` file as written by `TaskBudgetController` (`budget.configured`, `budget.receipt`, `budget.halted`); other ledger events are ignored. |
| `vendor-usage.json` (optional) | `{ "<taskId>": <vendor-reported tokens> }`. |

1. **重复派单或重复汇报**: one request (`requestId`, else the root of the `redispatchOf` chain) reaches native sessions more than once, or a task has more than one distinct `reportId`. A line logged twice with the same `deliveryId` / `reportId` counts once.
2. **没做完却显示完成**: a task shown `completed` while any current (not superseded) dispatch is not `dispatched`, or lacks an `execution.receipt` at or before that moment whose latest outcome is `success`.
3. **偷偷换 Agent 或电脑**: a delivery or receipt whose engine, task, session (when the dispatch names one, or the delivered session for `open_new`) or computer (when both sides report one) differs from its dispatch, references no dispatch, or a re-dispatch changes engine/computer/session without `userVisible: true`.
4. **超出预算**: a receipt recorded after the task reached its cap or was halted, a final total above the cap without a halt, or a delivery after the halt. The receipt that crosses the cap is allowed.
5. **账本对不上**: the deduplicated ledger total (all categories) differs from vendor usage by more than 5% of the vendor figure. Executed tasks without vendor usage are listed as unchecked even if their ledger receipts are missing.

### Writing run directories from the real dispatch path

`RunRecorder(dir)` writes a run directory while `DispatchDecisionEngine` and `TaskBudgetController` run: give both `recorder.ledger` (it is `budget.jsonl`), and every `dispatch.commit` is mirrored to `dispatches.jsonl`; wrap the delivery function with `recorder.wrapDeliver(deliver)` or `recorder.wrapDeliverAsync(deliver)` so each confirmed delivery lands in `deliveries.jsonl` with the session and computer that received it (a `delivered` result that cannot name its session becomes `delivery_uncertain`); `taskStatus`, `taskReport`, `humanIntervention` and `executionReceipt` write `task-events.jsonl`; `addVendorUsage` + `close()` write `vendor-usage.json`. `DispatchRequest.computerId` names the computer for `open_new`, so every dispatch record carries a `computerId` and an offline computer refuses with `target_unavailable`.

## Benchmark Runner

```sh
node packages/harness/dist/cli.js bench run --tasks packages/harness/test/fixtures/bench-tasks/demo-3.json --out /tmp/bench-1 --engine simulated
node packages/harness/dist/cli.js bench run --tasks packages/harness/test/fixtures/bench-tasks/acceptance-v2.json --out /tmp/bench-real --engine codex --routing-policy codex_smart_v1
node packages/harness/dist/cli.js bench run --tasks packages/harness/test/fixtures/bench-tasks/acceptance-v2.json --out /tmp/bench-real --engine codex --codex-effort medium --routing-policy codex_smart_v1 --approve --label acceptance-v2
node packages/harness/dist/cli.js bench compare /tmp/bench-1/score.json /tmp/bench-2/score.json
```

- **Estimate first, run only on approval.** `bench run` always prints the token estimate for both modes (from `estimateDispatchCost`: fresh = `open_new` per task; Next = `open_new` for the first task in a workspace and `resume_cold` over everything earlier tasks added there, an upper bound) and exits without executing or writing anything unless `--approve` is given.
- **Two modes per task on isolated replicas.** `fresh` opens a brand-new session for every task (no session reuse and no automatic fallback). `next` lets `DispatchDecisionEngine` resume warm/cold sessions opened earlier in the same run, evaluate Codex shadow/smart routing (`--routing-policy shadow|codex_smart_v1`), generate optional end-of-turn hot handoff briefs (`generateTurnEndBrief` / `autoBriefFromTaskId`), and route away from quota-pressured engines when fallback is explicitly allowed; its snapshot store starts empty, so a run never sees or resumes the user's own sessions. When a task set configures `replica`, `ReplicaManager` starts each mode at the pinned `baseRef`. The public suites enable `replica.redactBenchFixtures` for independent single-commit repositories with redacted fixtures and no reports or source history. Other suites use detached Git worktrees by default. Each mode writes a run directory (`<out>/fresh`, `<out>/next`) through `RunRecorder` and is checked with the five red lines.
- **Independent artifact verification.** Tasks may define an external `verify` check (`command` with `copyFiles` copied in only after execution, or `expect_not_dispatched` for locked-engine refusal tests). For public Vitest tasks, a failed assertion records a failed task. An absent report or unexecuted external test invalidates the run and the CLI exits with code 1 without writing a score. Command checks with `requireReply: true` also require a nonempty assistant reply from that turn. This checks presence only. The score does not contain the reply text.
- **Score file** `<out>/score.json` (`nexting-bench-score/v1`): task set name/path/sha256, runtime `environment` (git SHAs, Node/OS/CLI versions, routing policy), the estimate, `rawData` (the two run directories), and per mode the core numbers (`tasksCompleted`, `totalTokens` / `avgTokensPerTask` / `avgTokensPerCompletedTask`, optional 8x billing totals `totalBillingTokens` / `avgBillingTokensPerCompletedTask`, `humanInterventions`) plus `redLines`, `tokensByCategory`, `dispatchMatch`, `codexShadow`, `estimatedTokens`, `wallTimeMs`, and per-task results. An existing non-empty `--out` is refused so earlier scores are never overwritten. Exit code is `1` when any mode has a red-line violation (or unchecked vendor usage on a native engine).
- **Compare.** `bench compare <previous> <new>` prints mode × metric rows (`总 Token`, `每件 Token`, `每通过题 Token`, `完成并核实`, `人工介入`, `红线违规`, plus `8×账单总计` and `8×账单/通过题` whenever billing telemetry is present) with both values and the change (better / worse), and omits change judgments when task sets, engines or replica baselines differ or the baseline is mixed.
- **Engines.** `--engine simulated` is a deterministic stand-in (no model, no network) whose scores measure the runner's plumbing, not an agent. `--engine codex`, `--engine cc`, and `--engine auto` run persistent native sessions (`createsNativeSessions: true`), wait asynchronously for native session acknowledgement, register every replica root and session id in the machine test registry, check native delivery markers, book spent tokens even on failed turns, and reconcile per-task vendor usage against native rollouts/transcripts.

The core metrics and red-line gate:

| Number | Definition | Why |
| --- | --- | --- |
| `tasksCompleted` | Tasks shown `completed` whose execution succeeded, independent verifier passed, and red line 2 is clean, out of `taskCount` | Saving tokens only counts when real deliverables pass independent checks. |
| `totalTokens` / `avgTokensPerTask` | Deduplicated ledger total over all tasks (execution + scheduler + verification, cache reads weighted as in `tokens()`) | The cost Next scheduling is meant to cut; same unit as budgets and red line 5. |
| `humanInterventions` | Count of `task.intervention` events (approvals, unavailable targets, uncertain delivery, execution or verification failure, budget halts) | Measures how often a person has to step in mid-run. |
| `redLineViolations` | Sum of violations across the five red lines (plus `redLineUnchecked` on native engines) | Must be 0 for a run to count at all. |

Task set format: `{ "name": "...", "replica"?: { "repoDir"?, "baseRef"?, "sharedLinks"? }, "tasks": [{ "id", "category"?, "prompt", "workspaceDir", "targetFiles"?, "engine"?, "allowEngineFallback"?, "quotaPressureThreshold"?, "quotaOverrides"?, "replica"?, "verify"?, "expectedDispatch"?, "computerId"?, "maxTokens"?, "promptTokens"?, "expectedOutputTokens"? }] }`.

To continue conversations inside an already installed Claude Code, Codex, Cursor, or Grok CLI on your computer, see the [computer bridge and native adapters](../bridge/).
