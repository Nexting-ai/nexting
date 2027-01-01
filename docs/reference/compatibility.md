# Compatibility Matrix

Nexting distinguishes strictly between **verified** behavior (backed by recorded automated or live-engine runs) and **not yet verified** behavior. Synthetic tests never count as live-engine or physical-phone qualification.

Continuation results below apply within the [session ownership rules](architecture-and-security.md#5-native-engine-isolation--coexistence-with-official-nexting). Historical resume tests do not qualify external takeover or a live Desktop relay.

## 1. Scheduler, MCP & Skill

| Capability / Platform | Status | Recorded evidence | Remaining qualification |
| --- | --- | --- | --- |
| Scheduler core (`packages/harness`) | **Verified** | Full unit & boundary suite: planning, pledges, file-scope & read-only empty-scope verification, quota windows, per-kind first-pass & end-to-end cost facts, independent review, crash recovery, token ledger, 5 red lines | — |
| MCP server & Skill (`packages/mcp`, `skills/nexting`) | **Verified (macOS, Codex + Grok)** | All 10 tools verified against real scheduler runtime with stand-in agents; real macOS end-to-end run: Claude Code dispatched to Codex (pledge 5 min / 2 files, code + tests) → Grok Build read-only review passed → Claude verified (211 s, ~145k tokens, 0 breaches) | Other owner/reviewer engine pairs in live runs; Linux & Windows live CLI runs |
| Standalone host isolation | **Verified** | Verified standalone host keeps its ledger and network egress config separate from an installed official Nexting desktop app | — |

## 2. Connect Bootstrap, Relay & Mobile Clients

The [Mac Community target](../../apps/nexting/desktop/) has a separate local test. An Apple silicon Mac ran the desktop, native terminal and a separate Chromium phone viewport against the real loopback relay. QR redemption, encrypted scheduler state, reconnect and revocation were verified. This check does not establish phone hardware, live provider, microphone, or remote-control coverage.

| Capability / Platform | Status | Recorded evidence | Remaining qualification |
| --- | --- | --- | --- |
| Connect bootstrap (`packages/connect`) | **Verified (edge + real tunnel)** | Automated Worker + edge filter + launcher tests (14/14); real Cloudflare Tunnel end-to-end smoke test over `cloudflared --protocol http2`: stable hostname, phone pairing, computer restart reconnect without re-scanning, anti-phishing HTML block & cookie strip | Physical iPhone cellular switch & live push wake-up over Connect |
| E2EE Relay & protocol vectors (`packages/relay`, `apps/web/native`) | **Verified** | Cross-language E2EE envelope, key wrap, sequence recovery, approval fencing, deduplication, and revocation tests across bridge, relay, web, and iOS | — |
| iOS open-source client (`apps/ios`) | **Verified (Simulator)** | Builds via XcodeGen (`AgentControlLite`), unit tests passing, Simulator E2EE pairing, live chat, reconnect across relay restart, and revocation handling verified | Physical iPhone camera QR scan, Wi-Fi ↔ cellular switch, revocation, and duplicate-send check on one release candidate |
| [iPhone Community](../../apps/nexting/ios/) | **Simulator and protocol tests** | Built `NextingCommunity`. Simulator HTTPS pairing with the packaged Mac relay and bridge, duplicate rejection, encrypted read-only scheduler, refresh, background reconnect and live revocation. Protocol fixtures check creation, approvals, report delivery and retry identity. | Physical iPhone and live task execution using an authorized CLI |
| [Android Community](../../apps/nexting/android/) | **Emulator and protocol tests** | Android 16 emulator with packaged Mac relay, forwarded loopback port, one-use link, Codex and scheduler, restart and revocation. Native task flow with a local test runner checks refusal, a single approved file write and report. | Physical camera, USB cable, network switching, provider-backed runs |
| Android Lite (`apps/android`) | **Experimental** | Tunnel-zone URL policy rules verified; Gradle source included | Full physical-device qualification |
| Web client (`apps/web`) | **Verified** | Real Chromium browser suite covering E2EE sessions, history paging, approval fencing, Cursor journal quarantine, and reconnect recovery | — |
| Lock-screen APNs push (`packages/push`) | **Verified (integration)** | Automated registration, wake-up notification metadata contract, and revocation cleanup tests | Physical iPhone lock-screen delivery with operator APNs `.p8` key |

## 3. Agent Engine Matrix (Bridge & Phone Sessions)

All native engines run under the user's own local CLI installation and login.

| Engine | Discovery & CLI Check | Verified session & E2EE evidence | Not yet verified |
| --- | --- | --- | --- |
| **Claude Code** (`cc`) | Verified | Existing-thread continuation, reconnect sequence recovery, single-delivery dedupe across relay & bridge; real macOS MCP lead dispatch | Physical iPhone cellular switch across all actions |
| **Codex** (`codex`) | Verified | Real E2EE relay + bridge `thread/resume`, forced WebSocket drop & sequence recovery, duplicate requestId dedupe, iOS Simulator full pairing/restart/revocation walkthrough; real macOS MCP worker dispatch + harness benchmarks | Physical iPhone cellular switch & revocation |
| **Cursor** (`cursor`) | Verified | Native CLI `--resume` multi-turn continuation, iOS Simulator reconnect continuation, encrypted local operation journal & Chromium replay-quarantine tests | Physical iPhone approval, stop & cellular switch |
| **Grok Build** (`grok`) | Verified | iOS Simulator & macOS session reconnect continuation, bridge requestId dedupe; real macOS MCP read-only reviewer | Physical iPhone full walkthrough & cellular switch |
| **OpenCode** (`opencode`) | Verified | Real ACP E2EE session creation, multi-turn continuation, requestId dedupe, iOS Simulator live sync with desktop edits | Physical iPhone & cellular switch |
| **Kimi Code** (`kimi`) | Verified | Real ACP `initialize` & `session/list` enumeration; iOS Simulator & browser live send/reopen | Physical iPhone & cellular switch |
| **Pi** (`pi` + `pi-acp`) | Verified | Real physical iPhone self-hosted QR pairing, send/receive, and continuous session run | Cellular switch & push wake-up |
| **Antigravity** (`antigravity`) | Verified | Real ACP `initialize` & `session/list` enumeration of both the desktop App's and the CLI's conversations (macOS, CLI 1.6.7, App 2.43.1) | Message send, history, follow-up & cellular switch |
| **Hermes** (`hermes`) | Verified (probe) | Native directory detection & read-only probe | End-to-end send/reply & cellular switch |
| **OpenClaw** (`openclaw`) | Verified (probe) | Native directory detection & read-only probe | End-to-end send/reply & cellular switch |
| **DeepSeek Harness** (`dsh`) | Verified (probe) | Native directory detection & session creation probe | Model login, history replay, follow-up & cellular switch |

**Antigravity App conversations.** The desktop App and `agy` keep separate conversation stores. The bridge lists both, App first and in the App's own order, with `store: "app" | "cli"` on each row. Every Antigravity process keeps loaded conversations in memory and overwrites what another process added, so only the App itself reads out and continues its conversations. The bridge therefore adds a small [sidecar](https://antigravity.google/docs/sidecars/) named Nexting to `~/.gemini/config/sidecars/nexting`. Turn it on once on the App's Automations page: history, phone messages, stop and command approvals then go through the open App and appear in it. While the App is closed or Nexting is off there, history and messages are refused with the next step to take. An `agy` process only lists these conversations and never loads one. Text only, and questions the agent asks are answered on the computer. To remove it, turn it off there and delete that folder. On Windows App conversations are only listed. New conversations use the CLI. See `antigravity-stores.ts` and `antigravity-companion.ts` in `packages/bridge/cc-bridge/src/acp/`.
