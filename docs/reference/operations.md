# Operations and recovery

This reference covers running, backing up, upgrading, revoking devices, and recovering a self-hosted relay and computer bridge. The operator trusts the relay host and its Web application; end-to-end encryption protects content from passive transport or storage inspection, not from a malicious server operator.

## Connection and recovery

A paired iPhone has one active HTTPS origin. Switching phones or replacing a pairing requires a new invitation. Removing the local pairing erases local credentials and saved content. On the server, use the owner-only devices command, verify the exact phone device ID, revoke that ID, then check that the old device cannot open a fresh connection. Keep the owner file on the server. A relay that can be reached while the bridge is offline can confirm the grant but cannot return current computer history.

## Prepare the computer

Start with the [phone connection guide](../getting-started/connect-phone.md) for the single-computer quickstart, Tailscale setup, or Connect bootstrap options. Sign
in to one native CLI under the same OS user who will run the bridge. Use an
empty project you are willing to let it modify. The model and any subscription
come from that CLI's provider.

Use Node.js 22.13 or later in the 22 series, or Node.js 24 or later. The bridge
loads the built-in SQLite module for its local operation journal.

From the repository root, `npm run deps` installs the locked dependencies of the
five packages (`packages/bridge/cc-bridge`, `packages/bridge/desktop-bridge`, `relay`, `web` and
`push`) and `npm run build` builds the bridges, service and Web
client. The service uses the shipped desktop package's kernel-lock helper, so
build the full export even on a dedicated service host. For development, the
test suite uses the OpenSSL CLI to issue a temporary HTTPS test certificate and
Chromium for browser tests. See the [Web README](../../apps/web/README.md) to install
Chromium or select an existing browser, then run `npm test`.

Ownership uses system `lockf` on macOS, `/usr/bin/flock` from util-linux on
Linux and Node named pipes on Windows. Native Linux and Windows user journeys
still need real-machine qualification.

## Check the first task

The service terminal prints its listening address. Import the browser pairing
file at that address. The Web status **Connected · end-to-end encrypted** and
an enabled **＋ New** tell you the browser can start a conversation on that
engine. A new account may have an empty conversation list.

1. Use the exact absolute project path on the **Agent computer** in the new
   conversation form. Ask the Agent to write `hello.txt` containing `hello`.
2. Review any native permission request. Verify the file in the project and
   the completed answer in the browser.
3. Refresh and confirm you can read the same conversation. Send a follow-up in
   that conversation.
4. If you see an unknown send outcome, reopen the conversation and read its
   native history before deciding whether to send again. A Claude terminal
   may need to open first. If the page says your draft is kept, send once after
   the terminal appears.

If the connection is waiting, check the foreground service and **selected**
bridge, then run `npm run service -- doctor --data-dir DIR` for the service's
local storage and owner status. Keep the first error. Reinitializing an
existing deployment would give it a different identity.

## Docker Compose and phone pairing

From the exported source root, set `AGENT_DOMAIN` to the server's hostname and run
`docker compose -f deploy/compose.yaml up -d --build`. DNS must reach this host from both devices. The
host needs Docker Compose v2, open ports 80/443, and network access for image,
package and TLS certificate downloads. Named volumes retain the relay identity
and certificates across container replacements. Keep the same project name and
hostname on subsequent starts. Back up the stopped volumes privately. Deleting
the volumes invalidates pairings.

**Connect the Agent computer.** On the server, export only its engine credential:

```sh
ENGINE=cursor
docker compose -f deploy/compose.yaml exec relay node packages/relay/dist/cli.js bridge-config \
  --owner-bundle /data/admin/owner.json --engines "$ENGINE" --output /data/transfer/bridge.json
install -d -m 700 "$HOME/agent-control-transfer"
(umask 077 && set -C && docker compose -f deploy/compose.yaml exec -T relay cat /data/transfer/bridge.json > "$HOME/agent-control-transfer/bridge.json")
```

Transfer that file privately to the Agent computer, outside the source tree, with
mode 0600. On the computer, build the source using `npm run deps && npm run build`,
then run the bridge with the chosen CLI already logged in:

```sh
npm run bridge -- --config "$HOME/agent-control/bridge.json" --engines cursor \
  --state-dir "$HOME/agent-control/bridge-state"
```

**Pair the phone.** On the server, in a private interactive terminal:

```sh
docker compose -f deploy/compose.yaml exec relay node packages/relay/dist/cli.js invite \
  --owner-bundle /data/admin/owner.json --engines cursor --label phone
```

In the standalone iOS app, open **Connect computer** from Chat, then tap **Command** to select engines and copy or share the Docker Compose command. Run it on the host, then tap **Scan QR code** on the phone. In the embedded
mobile entry, choose **Self-hosted sessions → Scan pairing code**. Confirm
the displayed server. The same code can open the Web client with the phone camera.
Add `--format link` for the paste option. An invitation works once, expires
after five minutes and becomes invalid on service restart. Keep it private.
To revoke a paired phone, list `devices` and use `revoke --device-id ID` with
the owner bundle. Reopening the saved origin uses the phone's current grant.

For manual HTTPS deployments use the same `invite` command with the owner
bundle on the service host. The existing pairing-file flow remains available.

## Use a separate service host or phone

Choose a hostname you control and a trusted HTTPS reverse proxy on the service
host. Both the Agent computer and browser must be able to reach the same HTTPS
origin. The proxy must preserve the original Host and WebSocket upgrades on
all routes. Disable request logging for private API/media URLs and bodies.
The service listens on loopback behind the proxy. Opening a public endpoint is
an operator deployment step.

**On the service host**, build the export and choose an unused private directory.
Replace the example origin with your actual address **before initialization**.
A loopback trial retains its own identity and data.

```sh
ORIGIN=https://agents.example.com
ENGINE=cursor
SERVER="$HOME/agent-control-server"
mkdir -m 700 "$SERVER" &&
npm run service -- init --url "$ORIGIN" --data-dir "$SERVER/state" \
  --owner-output "$SERVER/admin/owner.json" --web-output "$SERVER/pairing/browser.json" --engines "$ENGINE" &&
npm run service -- bridge-config --owner-bundle "$SERVER/admin/owner.json" \
  --output "$SERVER/transfer/bridge.json" --engines "$ENGINE" &&
npm run service -- serve --url "$ORIGIN" --host 127.0.0.1 --port 7799 \
  --data-dir "$SERVER/state" --web-dir apps/web/dist
```

Point the HTTPS proxy at `127.0.0.1:7799`. For example, on a VPS with Caddy,
use your own fully qualified hostname in this site block and in `--url`:

```caddyfile
agents.example.com {
    reverse_proxy 127.0.0.1:7799
}
```

The default HTTP upstream preserves the original host and supports WebSocket
upgrades. For automatic public certificates, point DNS to this VPS and make
ports 80 and 443 reachable by the certificate authority and clients as needed.
Keep the Agent Control listener on loopback. A private LAN or VPN deployment
can use an existing proxy and a certificate trusted by each client.
See the [Caddy reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
and [automatic HTTPS](https://caddyserver.com/docs/automatic-https) documentation.

Keep `admin/owner.json` on the service host. Deliver `transfer/bridge.json` privately to the **Agent
computer**. This file grants bridge access to the selected engine. Deliver
`pairing/browser.json` to the **browser user**. Both files contain credentials.

**On the Agent computer**, build the same source export. Put the received
bridge file at `$HOME/agent-control-computer/bridge.json` in a private
directory (mode 0700 on Unix) with file permissions 0600. Run from the export
root under the user who signed in to the selected CLI:

```sh
ENGINE=cursor
COMPUTER="$HOME/agent-control-computer"
npm run bridge -- --config "$COMPUTER/bridge.json" --engines "$ENGINE" \
  --state-dir "$COMPUTER/profile"
```

Open the HTTPS address in the browser and import its browser file. Confirm the
first task and history on the Agent computer using the steps above. The bridge
connects out to the service. The deployment can use an operator-managed LAN,
VPN or HTTPS relay. Each topology still uses the self-hosted service.

The service suite exercises HTTPS pairing and WebSocket upgrades through a
TLS proxy on loopback. A simulated computer publishes its first catalog and
the paired client receives it. Confirm DNS, certificate trust, routing and
the actual Agent workflow separately on each device in your deployment.

For **another browser or phone**, issue a separate grant while the service is
running. These example commands run on the server in another terminal:

```sh
SERVER="$HOME/agent-control-server"
npm run service -- pair --owner-bundle "$SERVER/admin/owner.json" \
  --output "$SERVER/pairing/phone.json" --label Phone --engines cursor
```

Transfer only `phone.json` to that phone. Use the same trusted HTTPS origin on
a different network, import the file, open the same conversation and confirm a
fresh reply and history after reconnecting. Each grant supports one active tab
per engine. Granting a second engine later uses another `pair --engines` grant
and matching bridge configuration. The first grant keeps its original scope.

## Disconnect, stop and revoke

| Action | Effect and limit |
| --- | --- |
| Close tab / disconnect | Stops observation; unsent page drafts are not durable. Does not cancel native execution or revoke copied credentials |
| Forget pairing | Removes this browser's active pairing and displayed content. Does not revoke the grant elsewhere or erase native history |
| Conversation Stop | Requests cancellation of the observed execution. Require native stop evidence; a click/ACK is not success |
| Ctrl-C guardian | Stops its owned bridge children. Native tools may own execution separately; shutdown is not a passed conversation Stop |
| Ctrl-C service | Stops routing and releases its own lock after pending persistence. Does not undo already-forwarded commands |
| Revoke browser | Rejects its credential, closes sockets and removes future wrapped-key access. Cannot withdraw downloaded plaintext/keys or undo execution |

List devices, choose the exact browser device, then revoke:

```sh
node packages/relay/dist/cli.js devices --owner-bundle /private/deployment/owner.json
node packages/relay/dist/cli.js revoke --owner-bundle /private/deployment/owner.json --device-id EXACT_DEVICE_ID
```

Verify the old browser is rejected and a retained grant can synchronize. Existing
media capabilities for affected engines become invalid; re-upload as needed.
The bridge owns reconnection, the guardian owns process restart. Do not add a
competing restart loop around a healthy bridge. Refresh only observes; it must
not resume or resend execution.

## Diagnose and recover a crash lock

`doctor --data-dir DIR` reads local service state (including stored credential
hashes) but exposes only status/counts and a fingerprint. It does not read bundle
secrets, Keychain, bridge transcripts or model login, write files, acquire a writer
lock, or probe the network. The output is a snapshot, not service/model readiness;
changing state may require a later read.

Modern service instances hold a kernel lease before loading state and until close.
Init, startup and explicit recovery share this lease. Online pair/revoke/key/receipt
mutations run through that instance's StateStore. The lock is inside the private
service directory, not official `~/.nexting`. Never delete or replace
`.nexting/agent-control-service-owner.lock`: its inode identifies the POSIX lease.
Use a local filesystem and one host; shared network filesystems and adversarial
concurrent filesystem replacement are outside this deployment model.

After a crash, first stop the external supervisor's restart loop, if configured.
Run doctor on the exact directory. A present PID may have been reused; do not kill
it based on this report. A modern owner with an absent PID provides a lock ID and
state fingerprint for this explicit operation:

```sh
node packages/relay/dist/cli.js recover-lock --data-dir /private/deployment/service --expected-lock EXACT_LOCK_UUID --expected-state EXACT_STATE_SHA256
node packages/relay/dist/cli.js doctor --data-dir /private/deployment/service
```

Recovery takes the same kernel lease as startup, verifies private regular paths,
owner schema/directory/ID, local host and PID absence, then rechecks the state
fingerprint and owner. It archives only `service.lock` to `recovered-lock-UUID`.
It changes no credentials, keys or execution receipts and starts nothing.
A competing process or stale fingerprint fails closed; investigate instead of
blind retry. Explicitly run `serve` only after successful diagnosis.

Legacy `{pid, createdAt}` records lack the kernel-fence contract and cannot be
automatically recovered. Preserve the directory. An operator must identify every
old host/process/supervisor and prove all stopped before manually archiving that
exact lock. If proof is unavailable, leave it untouched and create a separate new
deployment/profile. PID absence here alone is insufficient. Never remove state,
receipts or Keychain items to repair a lock.

## Failures, upgrades and backups

| Observation | Safe next step |
| --- | --- |
| Helper unbuilt | Build the shipped desktop-bridge package before service; do not import an installed supervisor |
| Missing/unsafe/corrupt state | Check directory and ownership; retain bytes. Never initialize over old state |
| Bridge root/catalog/revision-floor/anchor missing | Preserve the profile; restore only a fully matched trusted set under qualified recovery, or deliberately create a new identity/profile |
| Sequence synchronization fails after reconnect | Keep browser storage and the bridge replay anchor. Check the matched Web/bridge artifact and current pairing; do not reset counters or repeat an unknown command |
| First encrypted readiness is still synchronizing | Observe confirmed key-sync progress. A deadline may resume from checkpoints; no model action is ready until the full generation is committed |
| Credential capacity | Revoke confirmed unused grants and verify retained peers; do not edit credential arrays |
| Session/bootstrap/receipt capacity | Stop new submissions; reconcile outstanding work and plan a fresh deployment. Never evict unknown receipts |
| Media capacity/expired image | Wait for normal TTL cleanup on later uploads or re-upload authorized content; do not edit media metadata |
| Storage failure/full disk | Stop writes, free unrelated disk space, inspect exact state and restart explicitly. Unknown outcomes remain unknown |
| Native error/approval unavailable | Diagnose that tool/current request; do not raise permissions or fabricate success |

Keep artifact receipts separate from private runtime state. Before an upgrade,
stop service and guardian cleanly and securely retain the current state/bundles.
Follow explicit artifact compatibility rules; absent a migration, use a new
deployment/profile. Earlier pilot formats do not silently upgrade. Never run two
versions on the same state.

There is no automated backup-restore ceremony. Service state includes grants,
key directories and replay receipts. Bridge recovery also needs its matching
identity, catalog, revision floors, sequence anchor and macOS trusted Keychain
state; one copied folder is not a proven backup. An old backup may restore replay
windows or revoked access. Keep it offline for deliberate recovery qualification,
or create a new independent identity. Do not bring it online as an improvised
rollback, and do not re-execute previously unknown operations during recovery.
