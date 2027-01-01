# Remote control: Swift packages

Screen capture, input, files, clipboard, sound and video transport between a
computer and the device that controls it. Everything here builds and tests on
macOS with Swift 6, without an account or a server.

| Target | What it does |
| --- | --- |
| `NextingRemoteProtocol` | Messages, limits, file transfer, input and display rules. No video library, no UI. |
| `NextingRemoteWebRTC` | The encrypted peer connection, video quality and recovery. The only target that imports `LiveKitWebRTC`. |
| `NextingRemoteMac` | The controlled Mac: capture, input, privacy cover, files, clipboard, sound, app control for agents. |
| `NextingNetwork` | Data streams between your own computers over the same peer connection. |
| `NextingRealtime`, `NextingRemoteCaptureProbe` | Small command line tools for live checks. |

```sh
swift build --package-path packages/remote-protocol
swift test --package-path packages/remote-protocol
```

The first build downloads the pinned `LiveKitWebRTC` framework from its public
GitHub release. Tests that need a real screen, a microphone or another computer
are skipped unless you set their environment variable.

## Your own product

`Sources/NextingRemoteProtocol/RemoteProductIdentity.swift` holds the service
address, bundle identifier, signing team, folder names, launchd labels and
keychain names. The values in this repository are placeholders, and the service
address never resolves. Replace that one file, nothing else. Changing a name
later means that computers which are already paired have to pair again.

A controller and a controlled computer find each other through a control plane:
sign-in, session claims, signalling and TURN credentials. That service is not in
this repository. `HostControlPlaneClient.swift` and `NetworkControlClient.swift`
show every request it has to answer.

## Other parts

- Windows and Linux computers: [`windows-remote-native`](../../apps/nexting/clients/windows-remote-native/), [`linux-remote-native`](../../apps/nexting/clients/linux-remote-native/).
- Video library: [pins, patches and build steps](WebRTC/README.md).
- Texts: `shared/i18n/desktop/<language>/remote-host.json` and `remote-mac.json`.
  Run `node shared/i18n/scripts/generate-desktop-i18n.mjs` after a change.
- Terminal schema: `node packages/remote-protocol/scripts/terminal-schema.mjs`.

## Behaviour worth knowing

- The controller draws the pointer itself (`cursor.sprite.v1`, `cursor.local.v1`).
  Asking for `cursor.video.v1` burns the system pointer into the picture and
  leaves ghosts.
- A capability change needs a new session.
- Input opens only after a current frame was shown and the host reported ready.
- Unlocking a locked Mac is optional. The password stays in the keychain of that
  Mac; the wire carries only a request and its result.
