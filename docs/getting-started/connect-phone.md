# Connect a Phone (or Browser)

For [Mac Community](../../apps/nexting/desktop/) and a native phone, go directly to [Community on iPhone and Android](#community-on-iphone-and-android). The Mac app already runs its own local relay and computer bridge.

For the command-line setup, the examples below grant **Scheduler** access, including dispatch and approvals. Use a one-time invitation only on a trusted device. Keep `scheduler` for tasks in the browser or Community apps. Omit `,scheduler` for chat alone or Lite. An existing chat pairing needs a new invitation to add Scheduler access.

## Choose your networking path

| Option | Server needed? | Stable URL across restarts? | Clients supported | Best for |
| --- | --- | --- | --- | --- |
| **Option 1: Connect bootstrap (Cloudflare Tunnel)** | No VPS (uses a lightweight Cloudflare Worker) | **Yes** | iOS, Android, Web (served from edge assets) | Zero server maintenance; reconnects automatically across reboots and Wi-Fi/cellular switches |
| **Option 2: Tailscale private HTTPS** | No public server | **Yes** (private tailnet only) | Web + self-built iOS | Developers already running Tailscale who want zero public endpoints |
| **Option 3: Your own server (Docker Compose)** | Your own VPS + domain | **Yes** | iOS, Android, Web | Full control over relay, storage, and optional self-hosted APNs push |

Before starting any option, build the workspace once on your computer (Node.js 22.13+ or 24+):

```sh
cd nexting  # skip if already at the repository root
npm run deps && npm run build
npm run computer -- check   # read-only check of detected native Agent CLIs
```

## Try the board in a local browser first

Run this from the repository root and keep it running. Loopback works only on this computer. Use one of the options below for a phone.

```sh
npm run computer -- --self-host --no-tunnel --engines cc,codex,scheduler
```

In a second interactive terminal at the repository root, generate a private, single-use link. Keep it out of logs and messages.

```sh
npm run service -- invite --owner-bundle "$HOME/.nexting-agent-control-computer/admin/owner.json" --engines cc,codex,scheduler --label browser --format link
```

Open the link on this computer within five minutes. On a phone, scan the HTTPS QR from one of the options below with the camera and open it in a browser. Finish pairing and open **Scheduler**. Check the folder and planned files before choosing **Do it this way**. At a task gate, **Approve step** continues and **Deny and cancel task** ends the task. **Allow once** and **Deny tool** apply only to the current tool call. Stop the foreground service with Ctrl+C.

---

## Option 1: No server — Connect bootstrap (`packages/connect/`)

In this architecture, **the relay still runs on your own computer**. A lightweight Cloudflare Worker (`packages/connect/`) only performs bootstrap:

1. Your computer proves ownership of its X25519 identity key.
2. The Worker assigns it **one stable hostname** (`<label>.<tunnel-zone>`, e.g. `k3f9x2.oss.example.com`) and a remotely managed Cloudflare Tunnel pointing strictly to `http://localhost:7799` on your computer.
3. All conversation payloads flow through the Cloudflare Tunnel directly to your computer and remain end-to-end encrypted—the bootstrap Worker never proxies chat transcripts, and an edge filter strips cookies and blocks arbitrary HTML/script responses so user computers cannot host pages under the operator's domain.

### Connect your computer to a Connect service

Install `cloudflared` (`brew install cloudflared` on macOS). Set `CONNECT_ORIGIN` to the actual HTTPS origin supplied by your Connect operator. Without one, try `npm run computer -- --self-host --quick-tunnel --engines cc,codex,scheduler` instead. This creates a temporary public address and requires pairing again after a restart.

```sh
npm run computer -- --self-host --connect-origin "$CONNECT_ORIGIN" --engines cc,codex,scheduler
```

- On startup, your computer receives its stable address and prints a single-use pairing QR code (valid for 5 minutes).
- Restarting the computer or switching networks keeps the exact same hostname—your phone reconnects automatically without re-scanning.
- If you want to run your own Connect Worker on your own Cloudflare account and domain, follow [packages/connect/README.md](../../packages/connect/README.md).

---

## Option 2: Private Tailscale HTTPS (no public endpoints)

Use [Tailscale Serve](https://tailscale.com/kb/1312/serve) (private tailnet only—do **not** use `tailscale funnel`) to terminate HTTPS on `https://<your-host>.<tailnet>.ts.net` and forward to `127.0.0.1:7799`.

> Do **not** combine `npm run computer -- --self-host --no-tunnel` with `tailscale serve`; `--no-tunnel` binds the relay to `127.0.0.1:7799` and rejects requests arriving with your Tailscale `Host` header (`403 host_denied`). Use one of the two tracks below so `--url` matches your Tailscale origin.

1. **Publish loopback port 7799 inside your tailnet:**
   ```sh
   tailscale serve --bg http://127.0.0.1:7799
   tailscale serve status
   ```
   Copy the exact `https://<your-host>.<tailnet>.ts.net` origin as `TS_ORIGIN`.

2. **Track A — Browser + self-built iOS (persistent disk state, no database):**
   ```sh
   TS_ORIGIN="https://<your-host>.<tailnet>.ts.net"
   STATE="$HOME/agent-control-tailscale"
   mkdir -m 700 -p "$STATE"

   npm run service -- init --url "$TS_ORIGIN" --data-dir "$STATE/state" \
     --owner-output "$STATE/owner.json" --web-output "$STATE/browser.json" --engines cc,codex,scheduler

   npm run service -- bridge-config --owner-bundle "$STATE/owner.json" \
     --output "$STATE/bridge.json" --engines cc,codex,scheduler

   # Terminal 1: relay
   npm run service -- serve --url "$TS_ORIGIN" --host 127.0.0.1 --port 7799 \
     --data-dir "$STATE/state" --web-dir apps/web/dist

   # In each new terminal, cd to the repo and set STATE="$HOME/agent-control-tailscale" again.
   # Terminal 2: computer bridge
   npm run bridge -- --config "$STATE/bridge.json" --engines cc,codex,scheduler --state-dir "$STATE/bridge-state"

   # Terminal 3: mint a 5-minute pairing QR / link
   npm run service -- invite --owner-bundle "$STATE/owner.json" --engines cc,codex,scheduler --label phone
   ```

3. **Track B — Self-built iOS with hosted-mode QR key pinning:**
   Start `npm run service -- serve --hosted --url "$TS_ORIGIN" --host 127.0.0.1 --port 7799 --web-dir apps/web/dist --memory-store yes` (or pass `DATABASE_URL=postgresql://...` for persistence across restarts), then start `npm run computer -- --hosted-origin "$TS_ORIGIN"`.

---

## Option 3: Your own server (Docker Compose)

Host `packages/relay/` on any VPS with Docker Compose v2 and open ports 80/443:

1. **Start the relay on your VPS** (replace `AGENT_DOMAIN` with your own hostname):
   ```sh
   export AGENT_DOMAIN=relay.example.com
   docker compose -f deploy/compose.yaml up -d --build
   ```
   For a multi-computer hosted relay backed by Postgres, use the template in [deploy/hosted/](../../deploy/hosted/) (`serve --hosted`).

2. **Export a computer-only bridge config** and copy it privately (`chmod 600`) to your Agent computer:
   ```sh
   docker compose -f deploy/compose.yaml exec relay node packages/relay/dist/cli.js bridge-config \
     --owner-bundle /data/admin/owner.json --engines cc,codex,scheduler --output /data/transfer/bridge.json
   ```

3. **Start the bridge on your computer:**
   ```sh
   npm run bridge -- --config "$HOME/agent-control/bridge.json" --engines cc,codex,scheduler \
     --state-dir "$HOME/agent-control/bridge-state"
   ```

4. **Pair your phone or browser:**
   ```sh
   docker compose -f deploy/compose.yaml exec relay node packages/relay/dist/cli.js invite \
     --owner-bundle /data/admin/owner.json --engines cc,codex,scheduler --label phone
   ```

For backups, upgrades, revoking lost phones, and lock recovery, see [Operations & Recovery](../reference/operations.md).

---

## Build the phone clients

The open-source phone clients are built and signed with your own developer certificate so they stay completely isolated from official Nexting apps (separate bundle ID, separate Keychain, no account).

### Community on iPhone and Android

In [Mac Community](../../apps/nexting/desktop/), open **Phones** and select the tools for this device. Every invitation starts with an empty selection. For the first test, leave execution tools disabled on the Mac and select just **Scheduler**. Generate a code and scan it in the Community app within five minutes. Confirm the address. An empty task list with a confirmed refresh is a valid connection.

Scheduler includes dispatch and approval rights when execution tools become available, including tools enabled later. Keep the page open until the phone appears. Check that a second redemption fails, reopen the phone app, then revoke access on the Mac and verify the phone disconnects. Disabling a tool on the Mac or clearing a phone's data leaves its grant on the Mac.

- Build [iPhone Community](../../apps/nexting/ios/) with `npm run self-build -- ios-community`. Use the NextingCommunity scheme and your own signing team for a physical iPhone. Pair over HTTPS.
- Build [Android Community](../../apps/nexting/android/) with `npm run self-build -- android-community`. Use HTTPS or the forwarded loopback port shown in Phones for USB testing.

These native targets use the self-hosted relay invitation. For Connect bootstrap, see the Lite clients below.

### iOS Lite (`apps/ios/`)

Requires macOS with Xcode and [XcodeGen](https://github.com/yonaskolb/XcodeGen).

1. Build the shared Web/E2EE bundle first (`npm --prefix apps/web ci && npm --prefix apps/web run build`).
2. Generate the Xcode project from `apps/ios/project.yml`:
   ```sh
   cd apps/ios && xcodegen generate
   ```
3. Open the generated project in Xcode, set your own Apple Development Team and bundle identifier, and configure the target build setting matching your chosen networking path:
   - **Connect bootstrap (Option 1):** set `NAC_TUNNEL_ZONE` to your operator tunnel zone (for example `oss.example.com`).
   - **Self-hosted relay (Options 2 & 3):** leave `NAC_TUNNEL_ZONE` empty or set `NAC_HOSTED_HOST` for a hosted-mode relay.
4. Build and install onto your iPhone or Simulator, open **Connect computer** in Chat, and scan the pairing QR code.

### Android Lite (`apps/android/`)

Experimental source built with Gradle (`apps/android/build.gradle.kts`). Set `TUNNEL_ZONE` in `build.gradle.kts` when pairing with a Connect bootstrap zone.

### Lock-screen push notifications (optional)

Apple requires an APNs `.p8` key bound to the Apple Developer Team that signed your iOS app. If you self-host a multi-computer relay and want lock-screen wake-up notifications ("turn finished" or "approval needed"—carrying routing metadata only, never message text), deploy [packages/push/](../../packages/push/README.md) with your own APNs key and bundle ID.
