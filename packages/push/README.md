# Push gateway

Lock-screen notifications for the Nexting Agent Control iPhone app: “this computer finished a turn” or “this computer needs your approval”. The phone never talks to this service. The computer proves its identity key, registers the APNs tokens its phones handed it over the end-to-end encrypted channel, and asks for a notification when an Agent finishes or needs approval.

What the gateway sees and keeps: the computer's public key (as a 16-character `computerId`), each phone's APNs token, sandbox/production and the time it registered. What a notification contains: the computer's name (≤ 40 characters), optionally the conversation title (≤ 80, omitted when the user turned titles off on the phone), the kind (`done` or `needs_approval`) and opaque engine/session identifiers so a tap opens the same conversation. No message text, paths, tool input or diffs exist in the API. Logs are counters and error names only: never tokens, titles, computer names, registration ids or more than four characters of a `computerId`.

A computer uses the gateway when it connects to a relay in hosted mode and has a configured gateway URL. The launcher's `--self-host` mode runs a relay on the computer and uses local notifications.

## API

All bodies are JSON with `"v": 1`; unknown fields are refused.

| Method | Path | Body / response |
| --- | --- | --- |
| `POST` | `/v1/host/challenge` | `{ v, hostPublicKeyB64 }` (raw 32-byte X25519, standard base64) → `{ v, challengeId, computerId, gatewayEphemeralPublicKeyB64, nonceB64, ciphertextB64, issuedAt, expiresAt }` |
| `POST` | `/v1/host/session` | `{ v, challengeId, proofB64 }` → `{ v, sessionToken, computerId, expiresAt }` (24 h, one per computer) |
| `POST` | `/v1/devices` | `{ v, deviceId, platform: "ios", token (hex), apnsEnvironment: "sandbox" \| "production" }` → `{ v, registrationId }` (201 new, 200 updated) |
| `GET` | `/v1/devices` | → `{ v, devices: [{ registrationId, deviceId, platform, apnsEnvironment, createdAt, updatedAt, deadAt, dead }] }` (no tokens) |
| `DELETE` | `/v1/devices/:registrationId` | 204, or 404 if it is not this computer's |
| `POST` | `/v1/send` | `{ v, registrationIds: [≤ 20], notification: { kind, computerLabel, sessionTitle?, engine?, sessionId? } }` → `{ v, results: [{ registrationId, status: "sent" \| "dead" \| "failed" \| "unknown" }] }` |

Everything after the session uses `Authorization: Bearer <sessionToken>`.

**Challenge.** The gateway makes an ephemeral X25519 key, derives an AES-256-GCM key with HKDF-SHA256 (salt = `challengeId`, info = `nexting-push-challenge-v1`) and seals a random 32-byte secret. The AAD is the transcript `["nexting-push-challenge-v1", gatewayOrigin, challengeId, computerId, hostPublicKeyB64, gatewayEphemeralPublicKeyB64, issuedAt, expiresAt]`. The computer answers `HMAC-SHA256(secret, "nexting-push-proof-v1\n" + transcript)`. The gateway stores only the SHA-256 of the expected answer; a challenge lives 10 seconds and is consumed by the first attempt. `computerId` is `base64url(SHA-256(public key)).slice(0, 16)`, the same value the relay uses.

**Delivery.** APNs HTTP/2 with token authentication. The topic is fixed to `ai.nexting.opensource.sessions`; the environment comes from the phone's registration. The alert title is the computer name; the text uses the app's localized keys (`PUSH_DONE`, `PUSH_DONE_TITLED`, `PUSH_NEEDS_APPROVAL`, `PUSH_NEEDS_APPROVAL_TITLED`) with an English `body` fallback. Apple's 410, or 400 with `Unregistered`, `BadDeviceToken` or `DeviceTokenNotForTopic`, marks the registration dead; it receives nothing until the phone registers a new token.

**Limits** (defaults from Orca's push gateway; override with `NEXTING_PUSH_LIMIT_<NAME>`): 300 notifications per computer per kind per 15 minutes (charged before sending, refunded when nothing reached Apple), 64 phones per computer, 20 registrations per send, 30 unauthenticated requests per minute per IP, 600 authenticated requests per minute per computer, 6000 per IP, 16 KiB bodies.

## Run your own

### Prepare the relay and iPhone build

Deploy a [self-hosted relay](../../docs/getting-started/connect-phone.md#option-3-your-own-server-docker-compose) on a hostname you control, such as `relay.example.com`. Use a second hostname, such as `push.example.com`, for the push gateway. Set the iPhone build setting `NAC_HOSTED_HOST` to your exact relay hostname, such as `relay.example.com`, without a scheme.

Follow the [mobile build steps](../../docs/getting-started/connect-phone.md#build-the-phone-clients) and set your own bundle identifier in `apps/ios/project.yml`. Use the same identifier in `PushPolicy.officialBundleID` in `apps/ios/Lite/PushNotifications.swift`, `APNS_TOPIC` in `packages/push/src/contract.ts` and `OFFICIAL_PUSH_BUNDLE_ID` in `packages/bridge/cc-bridge/src/selfhost/push-protocol.ts`. Build the computer and gateway from the source with those settings. Sign the app for a physical iPhone with your own Apple developer team and Push Notifications capability. Set `NEXTING_PUSH_ENTITLEMENTS` to your private entitlements file with `aps-environment`, and create an APNs authentication key (`.p8`) authorized for the same app and environment.

### Start the gateway

In a private environment file outside the checkout, set `PUSH_DOMAIN` to the gateway hostname, `PUSH_DB_PASSWORD` to a random URL-safe password (for example, generate one with `openssl rand -hex 24`), and `APNS_KEY_ID`, `APPLE_TEAM_ID` and `APNS_KEY_PATH` to your Apple credentials. Use an absolute path to the `.p8` file outside the checkout. Keep the key in a protected directory and ensure the mounted secret is readable by the container's `node` user.

Use the checked-in Compose file in place. Compose resolves its build context relative to that file, so an absolute path to the file works from any working directory.

```sh
docker compose --env-file /secure/path/push.env \
  -f /path/to/checkout/push/deploy/compose.example.yaml config --quiet
docker compose --env-file /secure/path/push.env \
  -f /path/to/checkout/push/deploy/compose.example.yaml up -d --build
```

Attach your TLS reverse proxy to the gateway's Compose network (`nexting-agent-push_default` by default) and route the gateway hostname to `push:8080`. For example, use `reverse_proxy push:8080` in the Caddy site block for `push.example.com`. The example keeps the gateway and Postgres ports on the Docker network. Set `PUSH_PROXY_IPS` to the proxy's address as seen by the gateway if you want per-client request limits through it.

For deployments outside Compose, build the image from the checkout root with `docker build -f packages/push/deploy/Dockerfile -t nexting-agent-push .` and supply the gateway settings below.

| Variable | Meaning |
| --- | --- |
| `NEXTING_PUSH_PUBLIC_URL` | The https origin computers call, for example `https://push.example.com`. Bound into every challenge. |
| `NEXTING_PUSH_DATABASE_URL` | Postgres connection string (tables are created on start). |
| `NEXTING_PUSH_DATA_FILE` | Instead of Postgres: one JSON file for a single gateway process. |
| `NEXTING_PUSH_APNS_KEY` or `NEXTING_PUSH_APNS_KEY_FILE` | The `.p8` key text, or a path to it (for example a Docker secret). |
| `NEXTING_PUSH_APNS_KEY_ID`, `NEXTING_PUSH_APNS_TEAM_ID` | 10-character Key ID and Team ID. The gateway refuses to start unless key, Key ID and Team ID are all set. |
| `NEXTING_PUSH_CLIENT_IP_HEADER`, `NEXTING_PUSH_TRUSTED_PROXIES` | Client address header, trusted only from loopback or the listed proxy addresses. |
| `NEXTING_PUSH_PORT` | Default 8080. |

### Pair and verify

On the computer, install and sign in to a supported native Agent. From a clean source checkout, run `npm run deps && npm run build` at the source root before launching the bridge.

1. From the computer, check that `curl --fail https://relay.example.com/health` and `curl --fail https://push.example.com/health` each return `{"ok":true}`. This checks HTTPS reachability. Notification delivery is verified on the phone.
2. From the source root on the computer, run `npm run computer -- --hosted-origin https://relay.example.com --push-gateway https://push.example.com`. Scan the pairing code with the signed iPhone app, confirm the relay hostname, open a conversation, and verify that a test message and the Agent's reply appear on both devices.
3. Allow notifications on the iPhone and check that the app reports Lock Screen notifications enabled. Start a turn in a known conversation and lock the phone before the turn ends. Expect one Lock Screen alert. Tap it and check that the app opens the conversation that started the turn.

## Tests

`npm test` runs the protocol, HTTP and store tests with a fake APNs transport. The Postgres store tests start a throwaway local cluster when `initdb` is installed and are skipped otherwise.
