# How Nexting Works

Nexting is built around one design conviction: **your lead agent should stay in charge of judgment, while deterministic software handles facts, commitments, and hard guardrails.**

## 1. Facts + Hands, not a hidden router

Many multi-agent tools either hide model selection behind opaque rules or turn delegation into stateless one-shot prompt forwarding. Nexting separates the roles:

- **Your lead agent (Claude Code, Codex, etc.) makes the decision.** It understands your goal, repository conventions, and trade-offs.
- **Nexting supplies verified facts** through `nexting_status`:
  - Which agents are installed and available right now;
  - Live subscription or BYOK quota windows and reset timers;
  - Active pledges and which files other agents are touching;
  - **Per-task-kind first-pass accuracy** (`performance.by_kind`): split across `code`, `research`, `review`, `plan`, `test`, `write`, `external`—distinguishing clean first-pass completions from tasks that needed review rejections or rework;
  - **Real end-to-end cost** (`performance.end_to_end`): average full wall-clock duration and total token count **including planning, pledging, independent review, and rework**, shown alongside execution-only tokens so your lead agent never underestimates coordination overhead.
- **Nexting enforces hard limits deterministically:** budget caps, file-scope boundaries, read-only verification rules, and refusal to let a dispatched worker recursively dispatch further.

## 2. The Pledge and the Notary

Coordination breaks down when one agent goes silent for ten minutes and you have no idea whether it is making progress, stuck, or rewriting unrelated files.

Before an assigned owner modifies a single file, it states a **pledge** ([spec/pledge.md](../../spec/pledge.md)):

- `make`: what will be true when finished (a verifiable state, not "working on it");
- `minutes`: how long it expects to take;
- `touch`: the exact relative files or folders it will modify (empty for read-only tasks);
- `given`: dependencies on preconditions or other live pledges (`p3`).

The local scheduler acts strictly as a **notary**:

1. **Silence means the pledge holds.** No polling noise while the agent is on track.
2. **A plan change is a revision with a reason.** Revising before the deadline is transparent and not penalized.
3. **File clashes are flagged immediately.** If two live pledges in the same folder name overlapping files, the notary warns the new maker before work collides.
4. **Breaches are recorded as facts.** Passing the deadline (`late`), modifying files outside `touch` (`scope`), failing independent review (`check`), or user send-back (`you`) are appended to the ledger and reflected in future `nexting_status` reads.

## 3. Independent Verification & Human Gates

A single agent finishing its own task and declaring "all tests pass" frequently misses edge cases or overstates completion.

- **Independent review:** After the owner finishes, a **different** agent reviews the diff read-only against the agreed work order and acceptance criteria.
- **Deterministic checks:** Before review, the notary verifies actual directory/git diffs against `touch` scope—while respecting explicit empty-scope (`touch: []`) read-only tasks so investigation questions are never falsely sent to rework.
- **Human gates (`waiting_you`):** Work pauses automatically and asks you (in your lead session or on your paired phone) whenever it hits a token budget cap, wants to edit files outside the agreed scope, requires a tool permission, or involves an external action.

## 4. When to Dispatch—and When Not To

Coordination is never free. Planning, pledging, and independent review each add model calls and wall-clock latency.

| Situation | Recommended approach |
| --- | --- |
| Quick bug fix, small edit, or simple question one agent can finish cleanly | **Do it directly in your lead agent.** Don't pay coordination tax when there is no benefit. |
| One subscription is nearing its quota cap while another is idle | **Dispatch** to balance quota across accounts without losing your lead session's context. |
| Parallel independent modules or long multi-step work | **Dispatch with clear `touch` scopes** so work runs concurrently without file collisions. |
| High-stakes change or architectural plan where blind spots are expensive | **Dispatch or request an independent review / second plan** from a different model family. |

## 5. Single Local Ledger

All pledges, work orders, token usage, and dispatch decisions live in an append-only local `ledger.jsonl` file on your computer. When a paired computer bridge is running, the MCP server connects to the bridge's local control socket ([spec/local-door.md](../../spec/local-door.md)) so your CLI lead agent and your phone share one live board.
