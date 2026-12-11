# Agent Control service

Routing service for Nexting Agent Control: connects your phone or browser to the bridges on your computer, for every supported Agent (Claude Code, Codex, Cursor, Grok Build and the ACP Agents). This package does not install, activate, update or contact an official Nexting Cloud service. MIT License (see the repository [LICENSE](../../LICENSE)).

The self-hosted operator, public-key directory and Web application origin are trusted. Native payload encryption protects content from passive storage/transport observation; it does **not** make a malicious administrator or a replaced Web application harmless. TLS, the browser, the computer and the operator's bundle files remain security boundaries. Session truth, model execution and history remain on the computer. The service stores credential hashes, public keys, recipient-wrapped session keys, mutation admission receipts and bounded ciphertext media. It does not store a durable transcript.

## Hosted mode

`serve --hosted` serves many computers from one process and a Postgres
database (`DATABASE_URL`). Each computer is a tenant keyed by `computerId`,
derived from its identity public key; it registers and reconnects by proving
that key (X25519 challenge). Credentials, device keys, session keys, receipts,
invitations, readiness, connection epochs, quotas and media are all scoped to
the computer that owns the credential. The self-hosted mode below is unchanged:
one owner, `state.json`, same mutations and limits. See
[hosted relay](../../docs/getting-started/connect-phone.md) for the protocol
additions, the app-only `nexting-agent-control-oss://pair?v2=` pairing code, limits (`NAC_LIMIT_*`), logging and a
generic Compose deployment.

## Build and local operation

Use Node 22.13+ in a supported major (22 or 24+). Build the shipped sibling
`packages/bridge/desktop-bridge` package first: its pure kernel-lock helper is a runtime
dependency, without the official supervisor entry. From this package:

```sh
npm ci
npm run typecheck
npm test
npm run build
node dist/cli.js help
```

Explicit local initialization and serving (starting these commands is an operator action, not part of installing the package):

```sh
node dist/cli.js init --url http://127.0.0.1:7799 --data-dir /absolute/private/service-state --owner-output /absolute/private/owner.json --web-output /absolute/private/browser.json
node dist/cli.js serve --url http://127.0.0.1:7799 --port 7799 --data-dir /absolute/private/service-state --web-dir /absolute/agent-control/web/dist
```

If either credential cannot be written or `init` is interrupted, first run
`node dist/cli.js doctor --data-dir /absolute/private/service-state` on the
same directory. With `missing_state` or `missing_directory`, choose two unused
filenames in writable private directories and repeat the original `init`.
An interrupted attempt can leave credential files for an identity that never
became active. Keep existing files and use the paths from the successful run.
With `valid_local_snapshot`, the deployment already exists. Use its matching
owner and browser files and the original `serve` command. For an invalid or
unsafe state, preserve the directory and its bundles for the recovery checks below.

Keep the owner bundle on the administering machine. It contains the administrator credential and credentials for every bridge. Give the browser its separate browser pairing file. For a bridge running on a different computer, export the engines that computer will run:

```sh
node dist/cli.js bridge-config --owner-bundle /absolute/private/owner.json --engines cursor --output /absolute/private/bridge.json
```

This offline command copies the selected bridge credentials into a new private file. It works with an existing owner bundle. Transfer the file privately to the computer and run its guardian with `--config /absolute/private/bridge.json --engines cursor`. The administrator and browser credentials stay on the administering machine. A copy of a bridge credential represents the same bridge identity, so use it on one executing computer at a time.

State directories must be private to their owner. Bundle files are created exclusively with mode `0600`. Tokens contain 256 bits of randomness. Keep credentials out of URL query strings and request logs. The Web app accepts a local browser bundle file or a fragment and removes the fragment after import.

For public access, use an HTTPS reverse proxy preserving the selected `Host` and WebSocket upgrades. The Node listener is HTTP behind that proxy and defaults to loopback. Keep `/selfhost/*` and `/api/*` out of access logs: media paths contain bearer capabilities, and bodies can contain credentials. Origin checks allow the public origin by default; `--allow-origin` deliberately grants another browser origin. The static Web application is served only from an explicit directory with a restrictive CSP and no third-party scripts.

Create or revoke a browser grant through the authenticated service:

```sh
node dist/cli.js pair --owner-bundle /absolute/private/owner.json --output /absolute/private/second-browser.json --label Laptop --engines cc,codex,cursor,grok
node dist/cli.js devices --owner-bundle /absolute/private/owner.json
node dist/cli.js revoke --owner-bundle /absolute/private/owner.json --device-id DEVICE_ID
```

Revocation closes the device's sockets, rejects its credential, removes its wrapped keys, advances peer revisions and invalidates all existing attachment capabilities for its granted engines, including bridge-uploaded attachments. Current peers must synchronize and old attachments must be uploaded again. Content or keys already downloaded cannot be withdrawn.

## Protocol

The export includes [canonical wire fixtures](../bridge/cc-bridge/test/e2e-canonical-vectors.json) and [encryption test vectors](../bridge/cc-bridge/test/e2e-golden-vectors.json) for independent implementations.

HTTP uses `Authorization: Bearer TOKEN`. Engine paths and each token's fixed role/device/bridge grants are checked independently. This version mints `bridgeId`, `accountDeviceId` and the bridge credential device ID as the same engine-specific UUID; editing them independently is unsupported. Key replacement requires a new device grant; registering the same key is idempotent.

| Endpoint | Contract |
| --- | --- |
| `GET /api/v1/e2e/policy` | Mandatory encryption, revision and stable account scope |
| `POST /api/v1/{engine}/device-keys` | Native X25519 SPKI public key; credential device ID and kind must match |
| `GET /api/v1/{engine}/peer-keys?exclude=DEVICE` | Only counterpart keys for the credential's bridge grant |
| `POST /api/v1/{engine}/session-keys` | Bridge only; `{sessionId,keyRevision,peerRevision,keys:[{deviceId,wrappedCek}]}` |
| `GET /api/v1/{engine}/session-keys?sessionId=ID&keyRevision=N` | Browser's own wrapped CEK and bridge public key; latest eight key revisions retained |
| `POST /api/v1/{engine}/media` | Raw `application/octet-stream` ciphertext; returns `{id,url,expiresAt,size}` |
| `POST /api/v1/{engine}/media/upload` | Native single multipart `file` ciphertext compatibility |
| `POST /api/v1/{engine}/media/sign` | `{urls}` to same-origin still-valid capability URLs or `null`; never extends TTL |
| `GET /selfhost/media/ID/CAPABILITY` | Bounded ciphertext; no redirect or URL query credential |
| `GET /selfhost/bridge-keys` | Administrator only: the bridge public keys this service lists, for the computer to compare with its own before showing a pinned pairing code |

Native WebSockets use `/cc-bridge/connect`, `/codex-bridge/connect`, `/api/v1/cursor-bridge/connect` and `/grok-bridge/connect`, with a bridge bearer header. The browser registers its public key, connects to `/selfhost/connect` and sends `{type:'selfhost_auth',token,engine,bridgeId}` within five seconds. Its server response includes the service `epoch`, bridge scope and status. Every reconnect requests a fresh native snapshot; cached snapshots are not replayed.

Browser operations use `{type:'selfhost_send',epoch,operationId,frame}`. `frame` retains the native encrypted protocol. Mutation admission requires the authenticated browser sender, current bridge epoch, current peer/key revision and owned session. Only native `cc_create_turn`, `cursor_create_turn` and `cc_term_start` may bootstrap a new session through a scoped bridge, valid wrapped-CEK envelope and reserved provisional identity. The computer authenticates/decrypts the bootstrap and publishes the authoritative session key.

Cursor transport cleanup requires the bridge's `selfhostRecovery:'cursor-local-v1'` hello and the service's matching policy confirmation. Only that bridge contract permits the service to acknowledge routed native events, including when no browser is open: the computer independently retains native history, current pending controls and execution receipts. Each ACK names the exact event, session, authenticated device and current bridge epoch. Old bridges are not acknowledged under this contract, and browsers cannot manufacture ACKs through the routing API. An ACK releases transport storage; it proves neither browser delivery nor execution success. The service checks encrypted envelope shape and routing scope; only endpoints can verify the native AEAD proof.

Grok business uses only `selfhost_grok_request` / `selfhost_grok_event`, with fixed `sessionId:'__grok_control__'` and the native AAD-v2 frame codec. Bare Grok business frames are refused. Only hello, heartbeat and key-policy controls remain visible to the service.

`selfhost_forwarded` means admission and a transport send, **not execution success**. Native execution receipts decide completion. Admission identifiers are flushed before forwarding. Duplicate operation, native request, intent or frame identities return `outcome_unknown`; they are never automatically re-executed. Service restart changes the connection epoch while retaining receipts. A disconnected command's outcome remains unknown until the computer supplies evidence.

## Bounds and recovery

- 64 active credentials, 96 sockets, 8 sockets per browser grant, one socket per bridge; no second bridge takeover.
- 2 MiB WebSocket frame, 128 queued frames, 4 MiB receiver backpressure, 60 frames/second with a burst of 120; ping and inactivity termination.
- 5,000 sessions and 5,000 provisional reservations per engine/bridge, eight key revisions per session, 30,000 admission identifiers per browser grant; no unsafe eviction to recover capacity.
- 256 KiB JSON body, 20 MiB ciphertext attachment, 256 MiB attachment pool, 24-hour attachment TTL, four concurrent uploads. API options can lower these limits for tests.
- Private atomic state snapshots, file and supported directory fsync, 64 MiB state ceiling. Storage failure blocks further use until the service is restarted and storage is checked.

A kernel lease inside the private service directory serializes init, startup and explicit lock recovery. The lifetime-owning StateStore also owns all online mutations. `service.lock/owner.json` binds its random lock ID to the canonical directory, host and PID. Normal close drains admitted writes and releases once. A crash leaves the sentinel and startup fails closed; it never silently removes a lock.

Use `node dist/cli.js doctor --data-dir DIR` for a read-only local snapshot. It reports state and capacity, process uncertainty and next steps without exposing credential hashes or reading bundle secrets/Keychain. It does not prove network or model readiness. `recover-lock --data-dir DIR --expected-lock UUID --expected-state SHA256` acquires the same kernel lease and requires an exact modern owner, unchanged state and proven absent local PID before archiving only the sentinel. It does not start anything, delete keys/state or discard replay receipts. Legacy lock records cannot be automatically recovered. Do not delete the kernel sentinel file. See [operations and recovery](../../docs/reference/operations.md) for complete first-use, HTTPS, revocation, upgrade and backup boundaries. This candidate has no automatic backup restore, replication or multi-process mode.

## Verification scope

Package tests use real loopback HTTP/WebSockets and cover authorization, Host/Origin/role/engine boundaries, immutable identity, wrapped-key recipient scope and history, all four routes, bootstrap restrictions, persisted duplicate receipts across restart, exclusive state access, revocation and media limits/capabilities.

From the exported repository root, after installing service and `packages/bridge/cc-bridge` dependencies:

```sh
node --import ./relay/node_modules/tsx/dist/loader.mjs --test tests/integration/native-bridge.test.ts
```

That integration runs the actual four native protocol stacks against this service and verifies initial readiness plus fresh snapshots after browser reconnection. It uses a temporary home/profile, in-memory identities and CEKs, empty session discovery, fake Cursor runtime, inert CLI resolvers, refused model execution and a loopback-only HTTP guard. It never activates an installed bridge or reads real user credentials/history. It proves protocol readiness, not live model quality, deployed TLS behavior, cross-network endurance or production readiness. The browser's crypto interop and real-browser journeys are verified separately in the Web package.
