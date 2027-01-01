---
name: nexting-agent-collab
description: Multi-agent coordination inside Nexting using the nexting-agent CLI and MCP server for isolated workspaces, scoped ownership, and the AOF+seq board.
---

# Nexting Multi-Agent Collaboration (`nexting-agent`)

Use `nexting-agent` (CLI or its stdio MCP server `nexting-agent mcp`) to spawn helper agents, coordinate over the append-only board, and manage isolated workspaces cleanly.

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
- The Runtime enforces read-only sandboxing and monotonic privilege bounds: a member can never grant a helper higher access than its own `NEXTING_ACCESS_PROFILE`.
- **No cascade-kill on stop:** stopping a parent agent does **not** automatically kill its helpers. Always inspect `orphanedHelperPtyIds` in the `stop` response and check `nexting-agent tree`, then explicitly stop and clean up orphaned helpers.

### 3. Race-Free Board Coordination (`post`, `read`, `wait`, `status`)

- **Never loop-poll `read`.** Block on `nexting-agent wait --since <seq>` instead (zero tokens, zero PTY injection).
- **Pass the highest `#seq` YOU have actually seen** to `wait --since <seq>` — never pass the board head blindly — so concurrent messages posted between `read` and `wait` are never skipped.
- **Reference prior events by `#seq`** (`--refs #4,#6`) instead of copy-pasting long outputs or diffs.
- Bodies larger than 4 KB automatically externalize to board artifacts (`artifacts/<seq>.md`). Use `read --include-artifacts` only when you need the full externalized body.
- Pass `--idempotency-key <key>` when retrying a `post` to avoid duplicate events.

### 4. Structured Routing (`--to`)

- Set `--to` strictly to the handle(s) that must act next. Routing uses the structured `to` field only — never rely on `@name` text inside a message body.
- Default workspace routing policy is `hub_and_spoke`: workers route updates and blockers to `next` / `coordinator` or their `ownerHandle`. Peer-to-peer messages are only permitted when the workspace explicitly enables `peer_mesh`.

### 5. Respect Human Intervention (`human_intervened`)

- When a user types directly into a worker terminal, the Runtime records `human_intervened` and pauses automated wake delivery for that worker until its PTY returns to `idle`.
- Do not override, interrupt, or re-prompt a human-intervened worker until the user finishes and the worker returns to `idle`.

## CLI Quick Reference

```sh
# For --brief, pass --workspace-id <id> if NEXTING_WORKSPACE_ID is unset.
nexting-agent spawn --engine codex --cwd /path/to/repo --handle worker-1 \
  --isolation share --access workspace_write --brief "Implement parser tests"

nexting-agent spawn --engine codex --cwd /path/to/repo --handle verifier-1 \
  --isolation inherit --access read_only --brief "Review diff on branch feat/x"

# Coordinate on the board (use --json for machine-readable output)
nexting-agent post --to next --kind done --summary "Parser tests pass" --refs #1,#2
nexting-agent read --since 0 [--seqs 1,2] [--include-artifacts] [--limit 50]
nexting-agent wait --since 3 --mentions-only true --timeout 30000
nexting-agent status

# Inspect ownership tree & manage lifecycle
nexting-agent tree [--workspace-id <id>]
nexting-agent stop worker-1 [--cleanup-workspace] [--force]
nexting-agent cleanup <workspaceIsolationId-or-ptyId> [--force]

# Root-only scope listing
nexting-agent scopes
```

## Stdio MCP Server

- **Prefer MCP tools when available:** when the `nexting_*` MCP tools (`nexting_post`, `nexting_read`, `nexting_wait`, `nexting_spawn`, `nexting_status`, `nexting_tree`, `nexting_stop`, `nexting_cleanup`) are exposed in the session, prefer calling them over shelling out to `nexting-agent` (avoids sandbox socket approval prompts), falling back to the `nexting-agent` CLI otherwise.

Run `nexting-agent mcp` to expose the same 8 operations over JSON-RPC 2.0 stdio without shell escaping:

- `nexting_spawn`
- `nexting_post`
- `nexting_read`
- `nexting_wait`
- `nexting_status`
- `nexting_tree`
- `nexting_stop`
- `nexting_cleanup`
