# Connect service (bootstrap for computers without a server)

A computer that has no server of its own runs the relay itself
(`npm run computer -- --connect-origin https://…`). This small Cloudflare
Worker gives that computer **one stable public hostname** and a
**Cloudflare Tunnel** to its relay, so a phone reaches it from any network and
restarts never need a new pairing code. The service never carries phone or
computer traffic: the tunnel runs from Cloudflare straight to the computer, and
conversation content stays end-to-end encrypted between phone and computer.

With a server of your own, you do not need this: deploy the relay there
(`deploy/hosted/compose.yaml`) and use `--hosted-origin`.

## Protocol

| Endpoint | Contract |
| --- | --- |
| `POST /connect/v1/challenge` | `{v:1, identityPublicKey}` → `201 {v, challengeId, computerId, serverPublicKey, nonce, expiresAt}`; 10 s, single use |
| `POST /connect/v1/tunnel` | `{v:1, challengeId, proof}` → `200 {v, computerId, hostname, origin, localPort, tunnelId, tunnelToken, checkInWithinMs}` |

The proof is the hosted relay's computer proof (`packages/relay/src/identity.ts`) with
`purpose = "tunnel"` and this service's origin in the transcript, so a proof for
one service cannot be used at another. The hostname is
`<HOST_PREFIX><label>.<TUNNEL_ZONE>`, where the label is the 12 bytes behind
`computerId` in lowercase base32. The tunnel is remotely managed; its only
ingress is `http://localhost:<LOCAL_PORT>` on the computer (chosen by the
service, not the caller) and a 404 for anything else. A proxied CNAME points the
hostname at the tunnel.

Calling `/tunnel` again returns the same hostname and tunnel (repairing ingress
or DNS that drifted, or recreating a tunnel deleted out of band) and counts as a
check-in. The launcher checks in at every start and every 12 hours. A computer
that has not checked in for `IDLE_DAYS` loses its tunnel and DNS record (daily
cron); if it comes back it gets a new tunnel at the same hostname.

## Edge in front of computer addresses

Bind this Worker to `TUNNEL_ZONE` (a custom domain on the zone name itself,
which also gets a certificate for one level below it) and route
`*.<TUNNEL_ZONE>/*` to it. Requests for a computer address then pass through
`src/edge.ts` before the tunnel:

- only the relay API (`/health`, `/selfhost/…`, `/api/v1/…`, WebSockets
  included) is forwarded, without the browser's cookies;
- a forwarded reply must be data (JSON or ciphertext); a page, script or image
  from the computer is replaced by a 502, and `Set-Cookie` is dropped;
- the web client at `/` and `/assets/` is served from the `ASSETS` binding (the
  operator's build of `apps/web/dist`), never by the computer;
- the zone itself and names deeper than one label answer 404.

So whatever a computer runs on its port never appears as a page of your
domain. Phone apps accept these addresses only when built with the zone
(`NAC_TUNNEL_ZONE` on iOS, `TUNNEL_ZONE` in `apps/android/build.gradle.kts`); the
launcher passes the assigned address to its relay and bridges itself.

## Limits

30 challenges per minute per source address, 5 new computers per hour per
source, 30 check-ins per hour per computer, and `MAX_TUNNELS` in total
(Cloudflare's default is 1,000 tunnels per account).

## Run your own

```sh
npm ci
cp wrangler.example.jsonc wrangler.jsonc   # fill in, keep private
npx wrangler d1 create agent-control-connect
npx wrangler d1 migrations apply agent-control-connect --remote
npx wrangler secret put CLOUDFLARE_API_TOKEN
npx wrangler deploy
```

Put the tunnel hostnames on a name used for nothing else (a separate domain,
or a subdomain such as `oss.example.com` behind the edge above), and build
`apps/web/dist` (`npm --prefix ../../apps/web run build`) before deploying with `ASSETS`.

## Tests

`npm test` runs the service against the real schema (node:sqlite) and an
in-memory Cloudflare, and the launcher's client (`deploy/connect.mjs`) against
the service.
