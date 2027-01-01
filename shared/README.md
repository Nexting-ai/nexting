# Shared parts

Presentation, text and terminal code that more than one client uses. Nothing here contacts a service on its own.

| Path | Purpose |
| --- | --- |
| `agent-display/`, `agent-usage/`, `composer-menu/`, `elastic-feed/`, `turn-rail/` | Display preferences, usage readings and small UI behaviours |
| `agent-observation/` | Receipts that let a bridge report a finished turn once |
| `AgentActivityPresentation.swift`, `agent-activity-fixtures.json` | Labels and bounded details for typed tool results. Other platforms test against the same fixtures |
| `chat-markdown/` | Typography of assistant replies, see its [README](chat-markdown/README.md) |
| `dictation/` | Browser recording and transcription through a speech service the caller names |
| `i18n/` | Locale rules, translations and their validator |
| `lucide/` | Icon paths from Lucide with their license, see its [README](lucide/README.md) |
| `managed-pty/`, `remote-terminal/` | Terminal sessions, see [Managed PTY](managed-pty/README.md) and [Remote terminal](remote-terminal/README.md) |
| `voice-route.ts` | Parser for a spoken instruction addressed to one computer |

`npm run test:shared` at the repository root checks types, translations and behaviour after `npm run deps`.

Only typed tool records may reach `AgentActivityPresentation.tool`. It must not rewrite stored messages, user text or execution state. Keep unknown and failed output available in the details and never present it as success.
