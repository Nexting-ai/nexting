# nexting-hermes-bridge

Standalone Hermes bridge. It connects a **loopback-only** OpenAI-compatible
provider (e.g. Ollama on `http://127.0.0.1:11434`) to a relay, so a phone can
chat with your local Hermes models through your own machine.

The bridge is fully standalone: it has no imports from any other Nexting
package and keeps reconnecting to the relay on its own.

## Install & run

```bash
npm ci
npm run build
node dist/main.js --config ~/.nexting/hermes-bridge.json
```

Node.js 22+ is required.

## Configuration

JSON file, default path `~/.nexting/hermes-bridge.json` (override with
`--config <path>` or the `HERMES_BRIDGE_CONFIG` env var):

```json
{
  "relayToken": "<token your relay issued for this computer>",
  "subdomain": "h-yourname",
  "providerBaseURL": "http://127.0.0.1:11434",
  "apiKey": "optional-provider-key",
  "model": "optional-explicit-model",
  "relayUrl": "wss://relay.example.com"
}
```

When a desktop app manages the bridge the file is token-free: `relayToken` and
`apiKey` are held in the keychain item of that app and handed to the bridge on an
inherited pipe (`NEXTING_SECRETS_FD`, read once at start by `src/boot-secrets.ts`
and `src/startup-secrets.ts`). With a pipe, those two values come only from it
and the file's copies are ignored; a missing pipe token is a config error
(exit 2). Without a pipe (npm or CLI install, Debug node launcher) the file
carries them as above.

Rules enforced by the reader (`src/config.ts`):

- The file must be a regular file (no symlinks), owned by the current user,
  with permissions no more permissive than `0600`, and at most 64 KiB.
- `providerBaseURL` must be plain `http` on a loopback host
  (`127.0.0.1`, `localhost`, or `[::1]`) with a valid port. Remote or
  auto-managed URLs are rejected.
- `relayToken` (file mode only) / `subdomain` are required non-empty strings; `apiKey`,
  `model` are optional. `relayUrl` is required unless `src/product.ts` names a
  default. Errors never contain secret values.

## Protocol (relay side)

- Connects outbound only:
  `<relayUrl>/relay/connect?token=<url-encoded>&channel=plugin&fencingVersion=1`.
- **Fencing v1**: answers `tunnel_fence` with `tunnel_fence_ack` and unwraps
  `tunnel_action` frames (HMAC proofs derived from the relay token). Frames
  from stale generations are dropped. Bridge→cloud frames are plain JSON.
- **Heartbeat**: sends `{"type":"heartbeat"}` every 30 s (plus a WS-level ping
  as secondary liveness). Missing `heartbeat_ack` for ~10 s ⇒ terminate and
  reconnect with bounded exponential backoff (3 s base, 60 s max, ±25% jitter).
- **Network recovery**: cloud WebSocket handshake timeout is 15 s. On macOS,
  route/DNS changes probe the open connection or wake a waiting retry; valid
  heartbeat replies preserve the connection. The first notification is immediate
  and a burst retains one trailing wake within 1 s. Other systems use the
  heartbeat/handshake/backoff fallback. These are transport deadlines, not a
  promise of end-to-end sync time; recovery never restarts the provider.
- **Status**: emits
  `{"type":"bridge_status","schemaVersion":1,"mode":"hermes","version":...,"ready":...,"checkedAt":...,"endpointPort":...}`
  on connect, after every provider probe, and on ready transitions. `ready` is
  only true after a successful provider probe.
- **RPC**: answers `gateway_rpc` with `gateway_rpc_result`
  (`sessions.list`, `chat.history`; unknown methods get an `error` result).
- **Chat**: inbound `{"type":"text","content","sessionKey"?,"msgId"?}` frames
  are deduped by `msgId`, appended to a bounded session store (50 sessions ×
  40 messages × 64 KiB), answered through `POST /v1/chat/completions`, and
  returned as `{"type":"agent_message","sessionKey","content"}`. Messages for
  the same session are processed strictly in order.

## Provider

Loopback OpenAI-compatible server only:

- Probe: `GET /v1/models` (10 s timeout, 64 KiB response cap). The configured
  `model` wins when present in the list, otherwise the first model is used;
  an empty list means not-ready.
- Chat: `POST /v1/chat/completions` with `{model, messages, stream:false}`
  (60 s timeout, 64 KiB response cap, 256 KiB request cap). The
  `Authorization: Bearer <apiKey>` header is sent only when `apiKey` is
  configured.

## Lifecycle

- The provider is re-probed every 30 s; readiness transitions re-emit
  `bridge_status`.
- `SIGTERM` / `SIGINT` stop the client, close sockets, and exit 0.
- Uncaught errors are logged and exit non-zero.

## Development

```bash
npm test        # node --test --import tsx test/*.test.ts
npm run build   # tsc -p tsconfig.json → dist/
```

Tests are hermetic: loopback HTTP/WebSocket fixtures only, no real cloud.
