---
name: nexting-agent-collab
description: Multi-agent coordination inside Nexting using the nexting-agent CLI and MCP server for isolated workspaces, scoped ownership, sidebar session discovery, safe sibling wake/send, and the AOF+seq board.
---

# Nexting Multi-Agent Collaboration (`nexting-agent`)

Use `nexting-agent` (CLI or its stdio MCP server `nexting-agent mcp`) to discover workspace sessions by sidebar title, read bounded session output, wake and message same-workspace siblings, spawn helper agents, coordinate over the append-only board, and manage isolated workspaces cleanly.

## Identity & Scoped Auth (Zero Config)

Inside a Nexting-managed PTY, the Runtime automatically injects:

- `NEXTING_MEMBER_TOKEN`: scoped per-member credential (never grants host root access).
- `NEXTING_MANAGED_PTY_ID`: your PTY ID.
- `NEXTING_WORKSPACE_ID`: your workspace ID (default board scope is `ws:<id>`, or `global-main` if unset).
- `NEXTING_MEMBER_HANDLE`: your board and ownership handle (`coordinator` when invoked as root).
- `NEXTING_ACCESS_PROFILE`: your ceiling (`read_only`, `workspace_write`, or `full`).

`nexting-agent` reads these automatically. Never search for or read the host daemon descriptor or root token from a member environment.

## Hard Runtime Guarantees vs Soft Agent Discipline

### 1. Workspace Isolation (`--isolation`)

Choose the lightest isolation mode that avoids collisions:

- `--isolation inherit` (default): use for readers, reviewers, verifiers, and strictly disjoint quick edits.
- `--isolation share`: use for parallel authors modifying the same Git repository. The Runtime provisions an isolated Git worktree sharing repo storage.
- `--isolation branch`: use when parallel builds, lockfiles, generated artifacts, or repository-wide state would collide. The Runtime provisions an isolated clone.

**Land before cleanup (Hard Runtime Guard):**
- Always commit, merge, or cherry-pick verified changes into the target branch **before** calling `nexting-agent cleanup` or `nexting-agent stop --cleanup-workspace`.
- The Runtime refuses to delete an isolated workspace that still has dirty files or unmerged commits unless `--force` is explicitly passed.

### 2. Access Profiles & Ownership (`--access`, `--can-spawn-helpers`)

- Always spawn reviewers, auditors, and verifiers with `--access read_only` on engines with native read-only sandbox enforcement (currently `codex`; unsupported engines fail closed with `unsupported_permission`).
- The Runtime enforces read-only sandboxing and monotonic privilege bounds: a member can never grant a helper higher access than its own `NEXTING_ACCESS_PROFILE`, nor wake/message a target whose `accessProfile` exceeds its own.
- **No cascade-kill on stop:** stopping a parent agent does **not** automatically kill its helpers. Always inspect `orphanedHelperPtyIds` in the `stop` response and check `nexting-agent tree`, then explicitly stop and clean up orphaned helpers.

### 3. Title-Based Session Discovery & Bounded Read (`status`, `resolve`, `read --title`)

- Call `nexting_status` (`nexting-agent status`) to inspect coalesced visible sessions with their desktop sidebar `displayTitle`, `sidebarOrder`, `engine`, `state` (`working` / `idle_alive` / `blocked` / `parked_retired` / `parked_historical`), `resumable`, and `isSelf`.
- Call `nexting_resolve` (`nexting-agent resolve --title <title> [--engine <eng>] [--state active|paused|all]`) to resolve a human-readable sidebar title deterministically.
- **Fail-closed ambiguity rule:** `nexting_resolve`, `nexting_read --title`, `nexting_wake`, and `nexting_send` ONLY auto-select a unique case-insensitive exact title match. Duplicate titles or substring/prefix-only matches return `status: "ambiguous"` with `candidates[]` — never guess; narrow with `--engine` / `--state`, pass the exact `--target <handle|ptyId>`, or ask the user.
- Call `nexting_read` with `title` or `target` (`nexting-agent read --title <title> [--lines 80]`) for a bounded read-only view (max 200 lines / 16 KiB) of a visible session's live screen (`live_screen`), paused native transcript (`native_transcript`), or recent board events (`board_history`). Omit `title`/`target` to read normal board events (`--since <seq>`).

### 4. Top-Level Sibling Wake & Send (`wake`, `send`) and workspace visibility Boundaries

- **Top-level user siblings (same canonical `workspaceRoot`, non-`read_only`):** can discover, read, post to, safely wake (`nexting_wake`), and send instructions to (`nexting_send`) one another by sidebar title or handle.
- Only a CLI created by this daemon can be woken after exit. A directory listing or an idle session alone returns `not_resumable`. Reconnect to the original terminal when it is available. Never switch to a raw resume command.
- **Safe paused-session resume:** waking a `parked_retired` or `parked_historical` session runs a mandatory fail-closed occupancy probe first. If the session is held externally (`external_occupied`), conflicted (`dual_conflict`), unconfirmable (`occupancy_probe_failed`), `shell` (`unsupported_engine`), or lacks a resumable `nativeSessionId` (`not_resumable`), the Runtime returns `status: "blocked"` without spawning.
- **Fresh scoped credentials & peer identity:** waking a paused top-level sibling preserves its `top_level_user` peer identity (it does NOT become a sub-agent), reuses its logical handle, keeps every previously exited `NEXTING_MEMBER_TOKEN` permanently revoked, and mints a brand-new scoped token for the resumed PTY. Any pre-existing `pendingWakeSeq` or new `--prompt` is delivered via the board.
- **Your message ends with Enter, so it is typed only when that cannot approve anything:** a running or just woken sibling gets it once its program reports `idle`. Until then the result says `delivered: false` with a `note`, and the message waits on the board. Do not send it again. If it cannot wait, or the sibling cannot reply to you, tell the user or post to `next`.
- **Strict ownership boundaries for sub-agents & `read_only` members:**
  - Agent-spawned sub-agents (`ownerPtyId` / `ownerHandle` set) remain confined to their own ownership lineage (self, direct owner, own descendants) and are blocked from discovering, reading, posting to, or waking unrelated top-level siblings (`ownership_permission_denied` / `not_found`).
  - `read_only` members (both top-level and sub-agent) may only perform read-only discovery/read and are strictly denied `wake`, `send`, and peer sibling `post`.
  - Cross-`workspaceRoot` and archived sessions are strictly invisible to members (`not_found`).

### 5. Race-Free Board Coordination (`post`, `read`, `wait`, `status`)

- **Never loop-poll `read`.** Block on `nexting-agent wait --since <seq>` instead (zero tokens, zero PTY injection).
- **Pass the highest `#seq` YOU have actually seen** to `wait --since <seq>` — never pass the board head blindly — so concurrent messages posted between `read` and `wait` are never skipped.
- **Reference prior events by `#seq`** (`--refs #4,#6`) instead of copy-pasting long outputs or diffs.
- Bodies larger than 4 KB automatically externalize to board artifacts (`artifacts/<seq>.md`). Use `read --include-artifacts` only when you need the full externalized body.
- Pass `--idempotency-key <key>` when retrying a `post`, `wake`, or `send` to avoid duplicate events.

### 6. Structured Routing (`--to`)

- Set `--to` strictly to the handle(s) that must act next. Routing uses the structured `to` field only — never rely on `@name` text inside a message body.
- Default workspace routing policy is `hub_and_spoke`: workers route updates and blockers to `next` / `coordinator`, their `ownerHandle`, or their own descendants, and non-`read_only` top-level siblings in the same canonical `workspaceRoot` may route directly to same-workspace top-level siblings (within monotonic `accessProfile`). Arbitrary peer-to-peer routing for sub-agents or cross-workspace members is only permitted when the workspace explicitly enables `peer_mesh`.

### 7. Respect Human Intervention (`human_intervened`)

- When a user types directly into a worker terminal, the Runtime records `human_intervened` and pauses automated wake delivery for that worker until its PTY returns to `idle`.
- Calling `nexting_send` / `nexting_wake --prompt` on a human-intervened running session returns `status: "blocked"` with `reason: "human_intervened"` without hijacking user input. Do not override, interrupt, or re-prompt until the user finishes and the session returns to `idle`.

## CLI Quick Reference

```sh
# Discover visible sidebar sessions, resolve by title, and read bounded tail
nexting-agent status [--include-history] [--json]
nexting-agent resolve --title "3" [--engine pi] [--state paused] [--json]
nexting-agent read --title "3" [--lines 80] [--json]

# Safely wake a paused sibling or send an instruction to an active/paused sibling
nexting-agent wake --title "3" [--engine pi] [--prompt "Summarize latest test run"] [--kind msg] [--json]
nexting-agent send --title "2" --prompt "Verify parser edge cases" [--refs #1] [--idempotency-key req-1] [--json]

# Spawn helpers (for --brief, pass --workspace-id <id> if NEXTING_WORKSPACE_ID is unset)
nexting-agent spawn --engine codex --cwd /path/to/repo --handle worker-1 \
  --isolation share --access workspace_write --brief "Implement parser tests"

nexting-agent spawn --engine codex --cwd /path/to/repo --handle verifier-1 \
  --isolation inherit --access read_only --brief "Review diff on branch feat/x"

# Coordinate on the board (use --json for machine-readable output)
nexting-agent post --to next --kind done --summary "Parser tests pass" --refs #1,#2
nexting-agent read --since 0 [--seqs 1,2] [--include-artifacts] [--limit 50]
nexting-agent wait --since 3 --mentions-only true --timeout 30000

# Inspect ownership tree & manage lifecycle
nexting-agent tree [--workspace-id <id>]
nexting-agent stop worker-1 [--cleanup-workspace] [--force]
nexting-agent cleanup <workspaceIsolationId-or-ptyId> [--force]

# Root-only scope listing
nexting-agent scopes
```

## Stdio MCP Server

- **Prefer MCP tools when available:** when the `nexting_*` MCP tools (`nexting_spawn`, `nexting_post`, `nexting_read`, `nexting_resolve`, `nexting_wait`, `nexting_status`, `nexting_wake`, `nexting_send`, `nexting_tree`, `nexting_stop`, `nexting_cleanup`) are exposed in the session, prefer calling them over shelling out to `nexting-agent` (avoids sandbox socket approval prompts), falling back to the `nexting-agent` CLI otherwise.

Run `nexting-agent mcp` to expose all 11 operations over JSON-RPC 2.0 stdio without shell escaping:

- `nexting_spawn`
- `nexting_post`
- `nexting_read`
- `nexting_resolve`
- `nexting_wait`
- `nexting_status`
- `nexting_wake`
- `nexting_send`
- `nexting_tree`
- `nexting_stop`
- `nexting_cleanup`
