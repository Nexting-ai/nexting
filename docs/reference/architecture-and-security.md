# Architecture & Security

This document describes how Nexting's local scheduler, computer bridge, Connect bootstrap edge, self-hosted relay, and open-source clients fit together—and the security and isolation boundaries enforced at every layer.

## 1. System topology

```mermaid
flowchart LR
    Lead["Lead Agent (CC / Codex / MCP client)"] <-->|User-only local socket| Sched["Local Scheduler & Ledger"]
    Sched <-->|Headless / ACP / CLI| Engines["Installed Agent CLIs (own logins & local history)"]
    Sched <--> Bridge["Computer Bridge Supervisor"]
    Bridge <-->|E2EE WebSocket| Relay["Local Relay + Connect Tunnel OR Self-Hosted Relay"]
    Relay <-->|TLS + E2EE frames| Client["Self-Built iOS / Android / Browser Client"]
```

- **Computer is the source of truth.** Full session transcripts, local execution state, model credentials, and the append-only pledge ledger (`ledger.jsonl`) stay on your computer.
- **Zero commercial dialing.** Open-source builds connect only to the local socket or to the explicit origin you configure. Commercial service domains are rejected by client and bridge origin policies unless an operator explicitly compiles a dedicated tunnel zone.
- **No silent telemetry.** Nothing uploads prompts, session titles, usage statistics, or crash dumps.

## 2. Local scheduler & control door

Programs on your computer (such as `packages/mcp/`) reach the scheduler over a private Unix domain socket (macOS/Linux, directory mode `0700`, endpoint file `0600`) or named pipe (Windows) authenticated by a 256-bit random token ([spec/local-door.md](../../spec/local-door.md)).

- **No recursive delegation:** When the scheduler spawns a worker step, it marks the worker environment so the worker cannot call `nexting_dispatch` to spawn further tasks.
- **Stale approval fencing:** Tool permissions and scope/budget gates (`waiting_you`) carry a snapshot of the exact live request (`scope`, `outside`, `toolBrief`). Answering a gate requires echoing that exact gate back; if the underlying request changed, the approval is rejected.
- **Kernel locks:** Both the bridge supervisor and individual engine children acquire kernel-backed file locks (`lockf` on macOS, `flock` on Linux, named pipes on Windows) so two processes never corrupt the same Keychain identity or state directory.

## 3. End-to-end encryption & relay trust model

When connecting a phone or browser through `packages/relay/`:

- **Application-layer E2EE:** Message payloads, tool approvals, and bounded ciphertext media are encrypted between your computer bridge and authorized clients using X25519 key wrapping and authenticated sequence recovery. Reconnecting proves a fresh encrypted sequence exchange before writes resume.
- **Bounded deduplication:** Both the relay operation table (`operationId`) and the bridge memory window (`(sender, session, requestId)`) guard against duplicate prompt execution on reconnect.
- **What the relay operator can see:** Connecting IPs, device and engine IDs, public keys, routing metadata, and ciphertext timing/sizes. The relay never holds plaintext decryption keys and does not store a durable transcript.
- **Trust boundary for the Web client:** Whoever serves the Web application controls the JavaScript running in the browser. For self-hosted deployments, choose a relay host you trust; for zero-server Connect deployments, the Web app is served by the Connect edge's own static asset bundle, never by an untrusted computer behind a tunnel.

## 4. Connect bootstrap edge security (`packages/connect/`)

When running without a VPS (`npm run computer -- --self-host --connect-origin ...`), the relay runs on `127.0.0.1:7799` on your computer and connects outbound through a remotely managed Cloudflare Tunnel:

- **Proof of key possession:** The computer signs a short-lived challenge (`POST /connect/v1/challenge` → `POST /connect/v1/tunnel`) with its X25519 identity key bound to `"tunnel"` and the exact Connect service origin, preventing cross-service replay.
- **Locked ingress:** The service creates a remotely managed tunnel whose sole ingress target is `http://localhost:7799`; the computer cannot redirect it to another host or port.
- **Anti-phishing & cookie isolation (`src/edge.ts`):** Every request to `<label>.<tunnel-zone>` passes through an edge Worker before reaching the tunnel:
  - Only relay API routes (`/health`, `/selfhost/...`, `/api/v1/...`, and WebSockets) are forwarded to the computer;
  - Browser `Cookie` headers are stripped before forwarding, and `Set-Cookie` headers from the computer are dropped;
  - Forwarded responses must carry data (JSON or ciphertext)—any HTML, JavaScript, or image returned by a computer is replaced with `502`, preventing a user computer from hosting phishing pages under the operator's domain;
  - The Web client at `/` and `/assets/` is served strictly from the operator's immutable `ASSETS` bundle;
  - The bare zone apex and multi-level subdomains return `404`.
- **Rate limits & reaping:** Per-IP challenge/creation limits and a daily cron job that removes tunnels and DNS records after `IDLE_DAYS` (default 30 days) of inactivity.

## 5. Native engine isolation & coexistence with official Nexting

**Only a CLI session created by Nexting may be resumed independently.** Local, mobile and Web clients relay to the verified original application or terminal. Its disappearance never authorizes a second writer. See the [product contract in Chinese](../zh/session-ownership.md).

The bridge records a native new-session acknowledgement in its state directory, scoped to the engine, account, device and session ID. Existing history, metadata and successful past sends provide no creation evidence. A missing or damaged record leaves the conversation external, including after an upgrade: one started from a phone before these records existed is external too. Users may continue it in the original app or explicitly create a separate CLI conversation.

The open-source bridge uses its own state directory, Keychain namespace, and lock root so it can run safely alongside an official installed Nexting desktop app without corrupting settings or hijacking active terminals.

| Engine | Isolation enforced by the open-source bridge | External session ownership detection |
| --- | --- | --- |
| **Claude Code** | Skips shared `~/.claude.json` trust writes; never copies environment variables/keys from other running processes; never takes over user terminals or official app helpers | Checks `~/.claude/sessions` for any live PID outside this bridge's process tree; refuses writes (`cc_session_active_elsewhere`) while keeping history readable |
| **Codex** | Runs its own isolated stdio app-server (never shares the persistent Codex daemon or Desktop IPC); parses TOML config atomically and disables only proven private Nexting MCP entries while preserving user third-party MCP servers | Codex Desktop-owned sessions stay read-only and direct the user back to the native app |
| **Cursor** | Spawns its own `cursor-agent acp` subprocess; never writes to Cursor.app's sidebar pin/archive database; retains bridge-created history in an encrypted local operation journal with atomic capture fences | Forward only to a verified native Desktop target where supported. Never clone a Desktop thread into a CLI session |
| **Grok Build** | Runs `grok agent --no-leader stdio`; never modifies `~/.grok/config.toml` `use_leader` or probes `~/.grok/leader.sock` | Reads `~/.grok/active_sessions.json` (excluding self) and refuses writes (`grok_session_active_elsewhere`) when held elsewhere |
| **Antigravity App** | The open App reads and continues its own conversations through its [Nexting sidecar](compatibility.md#3-agent-engine-matrix-bridge--phone-sessions) | Refuses history and messages while the App is closed or Nexting is off there. An `agy` process only lists them |
| **Other ACP engines** | Start new sessions with native `session/new` | Listing a session grants no authority to call `session/load`, even for history |

Where no original transport is available, the bridge rejects independent execution with `external_session_unavailable` or an existing, more specific restriction. History remains available where it can be read passively. Clients keep the typed text and name the next step: continue in the original app or terminal, or start a new conversation. Only a proven pre-dispatch failure can be retried safely. Ambiguous delivery must never trigger automatic replay.
