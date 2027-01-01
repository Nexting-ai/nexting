# Packages

The components that run on your computer, your server, or a Cloudflare Worker. Each package builds and tests independently.

| Package | What it does |
| --- | --- |
| [harness/](harness/README.md) | The scheduler core: pledges and their notary, one owner per piece of work, quota tracking, independent review, per-kind first-pass & end-to-end cost facts, dispatch decisions, session snapshots, token ledger, BYOK accounts. Zero dependencies on other workspace packages. |
| [mcp/](mcp/README.md) | The MCP server that gives the agent you already use the scheduler's tools (`nexting_status`, `nexting_dispatch`, `nexting_pledge`, etc.). Bundles into standalone Node files. |
| [bridge/](bridge/README.md) | Engine adapters for Claude Code, Codex, Cursor, Grok Build, and ACP agents, plus the scheduler runners, local control door, and process supervisor. |
| [connect/](connect/README.md) | Lightweight Cloudflare Worker bootstrap that assigns each computer one stable HTTPS hostname and Cloudflare Tunnel (with edge anti-phishing & cookie stripping) so phones connect without a dedicated VPS. |
| [relay/](relay/) | End-to-end encrypted relay you host yourself (single-computer or multi-computer). Routes ciphertext frames and never holds decryption keys. |
| [push/](push/README.md) | Self-hosted APNs push gateway for wake-up notifications on your own iPhone build. |
| [remote-protocol/](remote-protocol/README.md) | Swift packages for remote control: protocol, WebRTC peer, Mac host and computer-to-computer streams. |
