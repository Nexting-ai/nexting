# Nexting community plugin for OpenClaw

The `pinclaw` channel connects a local OpenClaw gateway to compatible devices. A local client can send text and attachments, register device tools, and receive replies over a loopback WebSocket. The gateway, AI provider and any relay you choose can process the data you send. Keep your configuration, pairing codes, local device state and credentials private.

## Build and test

Use the source checkout to test this edition. The npm registry can contain other versions. Run the following commands in `plugin/`.

```sh
npm ci --ignore-scripts
npm test
TEST_OPENCLAW=1 npm test
TEST_OPENCLAW_GATEWAY=1 node --test test/gateway-smoke.test.mjs
```

The first test run checks the TypeScript contracts, builds the plugin and exercises the server and the packed files. The second also loads the packed channel and CLI in an isolated OpenClaw home. The last command starts a temporary loopback gateway and checks authentication and health without using a model. The connector accepts protocols 3 and 4. Streaming replies must identify their run. The standalone plugin targets Node 22 or newer. Use Node 26.1 or newer for the host test. Review any host warnings before installing software. Report suspected security issues privately using [SECURITY.md](../SECURITY.md).

## Local setup

Enable the plugin in your OpenClaw host. Merge this section into the existing `~/.openclaw/openclaw.json` and replace the example with a unique random token. The local listener rejects a blank token. Keep the file readable only by your user.

```json
{
  "channels": {
    "pinclaw": {
      "enabled": true,
      "wsPort": 18790,
      "authToken": "replace-with-a-random-local-secret"
    }
  }
}
```

Start the gateway with `openclaw gateway run`. Check `http://127.0.0.1:18790/health` locally. The plugin binds to loopback. Keep this port private. The device authenticates by sending an `auth` frame with its nonempty `deviceId` and the local `token`. The gateway and the relay each use separate credentials.

A device may supply tools and context hints. The host can include that context in prompts and cache the last reported state on disk. Each configured account needs its own port and local token. Routes and device caches are scoped by account. Connections using one OpenClaw gateway can still share its workspace and conversation history. Use separate gateway profiles for users who should have separate data.

## Optional relay

This build has no default relay or remote version check. Local use needs neither. A relay operator must support the plugin protocol, including `/relay/connect` and the pairing endpoints below. A generic WebSocket tunnel or a remote desktop relay alone does not implement this protocol.

- Relay operators must accept `Authorization: Bearer <token>` during the WebSocket upgrade. Update servers that read only the old URL parameter before upgrading the client. The client never falls back to putting a token in a URL.
- For interactive pairing set `PINCLAW_RELAY_URL` in the process running `openclaw pinclaw login`. The plugin requests `/api/v1/relay/bootstrap` and shows a link under `/account/pair` at the same base address. Use the returned code privately and restart the gateway. Reconnects do not rotate that code.
- For an existing relay credential set `relay.enabled`, `relay.url` and `relay.token` together under the selected account. For the default account only, the pair `PINCLAW_RELAY_URL` and `PINCLAW_RELAY_TOKEN` can supply these when there is no saved relay block. A saved token without its URL needs that URL added before starting the relay.
- Use an HTTPS or WSS base address. Plain HTTP and WS are accepted only on loopback for local testing. Put credentials in the token field. Keep the path free of secrets.
- `openclaw pinclaw status` reports saved configuration for the default account. `openclaw pinclaw logout` removes its saved relay and preserves local authentication. Unset relay variables in the host environment and restart to stop using the relay.
- Inline attachments work offline. Remote attachments require an HTTPS URL on the configured relay origin. A message can carry up to eight attachments. Each file is limited to 20 MiB and the complete encoded WebSocket frame to 25 MiB.
- The optional image and audio tools call configured model providers. Supplying both relay environment variables can enable remote media uploads. Leave them unset to keep generated media local to the host.

## Plugin Structure

```
├── index.ts                 # Plugin entry — registers channel, hooks, CLI commands
├── build.mjs                # esbuild script (TS → JS transpile for npm)
├── openclaw.plugin.json     # Plugin manifest (channelConfigs, configSchema)
├── package.json             # npm package config
├── src/
│   ├── channel.ts           # Channel adapter (config, outbound, lifecycle)
│   ├── types.ts             # WebSocket protocol definitions
│   ├── relay-client.ts      # Cloud relay connection
│   ├── cli-auth.ts          # Login/logout/status CLI handlers
│   ├── runtime.ts           # Shared runtime state
│   ├── ws-server.ts         # WebSocket server exports
│   ├── interactive-ai.ts    # Play button — lightweight standalone AI calls
│   ├── core/                # Standalone server (HTTP + WS + device management)
│   ├── acp/                 # Agent Control Protocol (local agent orchestration)
│   └── tools/               # Server-side tools (image gen, audio gen, etc.)
└── dist/                    # Build output (generated, not committed)
```

## Local HTTP endpoints

Requests for device details, version information and controls require the local token. Send it in the `Authorization: Bearer <token>` header. Keep credentials out of URLs.

| Route | Method | Purpose |
| --- | --- | --- |
| `/health` | GET | Device count and gateway readiness |
| `/version` | GET | Version read from this plugin package |
| `/devices` | GET | Connected device IDs |
| `/message` | POST | Send `content` for a `deviceId` and wait for the agent reply |
| `/push` | POST | Address `text` to one `deviceId` |
| `/notify` | POST | Send a `message` to the specified device |

A directed push returns `ok: false` if its recipient is offline. There is no offline queue here. A successful write only confirms that the local socket accepted the frame.

## Adding Server Tools

Create a file in `src/tools/` and it will be auto-discovered:

```typescript
// src/tools/weather.ts
import type { ServerTool } from "./types.js";

export default {
  name: "get_weather",
  description: "Get current weather for a location",
  parameters: [
    { name: "city", type: "string", description: "City name", required: true },
  ],
  async execute({ city }) {
    // Your implementation
    return { temperature: 22, condition: "sunny", city };
  },
} satisfies ServerTool;
```

The AI agent will automatically see and use your tools.

## Contributing

We welcome contributions! Nexting's core is open source (MIT).

1. Fork this repository
2. Create your feature branch (`git checkout -b feature/amazing`)
3. Commit your changes
4. Push and open a Pull Request

## License

MIT License. See [LICENSE](../LICENSE) for details.

---

<p align="center">
  <strong>Built for <a href="https://openclaw.ai">OpenClaw</a></strong><br/>
  <sub>The first hardware-native AI wearable for the open-source agent platform.</sub>
</p>
