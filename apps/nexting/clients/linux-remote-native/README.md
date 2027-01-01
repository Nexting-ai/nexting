# Linux remote desktop host

Build with `make`. On Ubuntu the build uses `build-essential`, `pkg-config`, `libglib2.0-dev`, `libgstreamer1.0-dev`, `libgstreamer-plugins-base1.0-dev`, `libgstreamer-plugins-bad1.0-dev`, and `nlohmann-json3-dev`. The result is `build/nexting-linux-remote`.

The executable uses host GStreamer plugins from `gstreamer1.0-plugins-base`, `gstreamer1.0-plugins-good`, `gstreamer1.0-plugins-bad`, `gstreamer1.0-plugins-ugly`, `gstreamer1.0-nice`, and `gstreamer1.0-pipewire`. Desktop capture requires a working session bus and ScreenCast portal. Input requires a RemoteDesktop portal with keyboard and pointer access, explicitly granted on the chosen display. The GNOME backend is `xdg-desktop-portal-gnome`.

- `--probe` reports runtime elements and portal interface availability (including `clipboard` and `audio`) without opening a session or prompting. It does not predict an approval decision.
- `--serve` runs one JSONL peer owned by the invoking process. It exits when the owner dies, including during portal setup. A file-only session uses the `file` channel and can run without a desktop or session bus. Plan for a 64 KiB maximum file message, including the wire header. The shared 16 KiB chunks fit.
- Desktop sessions encode one approved monitor in H.264 at up to 60 fps with progressive adaptive quality (`video.adaptive-preset.v1`, `NVR1` receiver feedback, relay bitrate ceilings, and dynamic scaling downstream of `videorate` so portal geometry checks remain exact). They can include files, portal-authorized input, scoped clipboard, and fail-open PipeWire/PulseAudio default sink monitor system audio (`audio: true`, Opus RTP in its own `screen-audio` MediaStream; never captures microphones). A capture geometry change ends the peer and requires a new grant. Display switching and in-place ICE restart are currently unavailable. In-place ICE restart (`peer.offer` with `iceRestart: true`) remains fail-closed (`ice_restart_unsupported`) because GStreamer 1.28.2 `webrtcbin` / `libnice` 0.1.23 does not implement ICE restart or local candidate regathering (upstream GStreamer issue 1318, draft merge request 4611; earliest target GStreamer 1.30).
- Clipboard is scoped to the approved RemoteDesktop session and negotiated on its own channel. Desktop host capability advertising (`clipboard`, `audio`, and `video.adaptive-preset.v1`) is enabled for verified Linux sessions; the Portal permission diagnostic `--clipboard-probe` requests clipboard access with zero input devices and prints only the portal grant flags.
- `--capture-smoke` asks the portal to share one monitor and reports the dimensions and latency of the first captured frame.

The terminal transport exchanges media-free control and output frames using the canonical native admission schema. Its password path uses the controller's native `/usr/bin/zenity` prompt and the host's packaged logind observer and PAM verifier. A verifier receives the password over a one-use unnamed socket, and the native peer sends only a challenge result to the desktop process. `--terminal-capabilities` probes runtime WebRTC DataChannel support, packaged host auth helpers (`terminal-observer` and `terminal-password`), and `/usr/bin/zenity`, failing closed whenever a required component is absent. The build reuses the portable headers in the sibling folder `windows-remote-native/src`.

Run the independent WebRTC answerer on Linux with `python3-gi`, the GStreamer GIR packages, and the runtime plugins above. The input test also requires the GTK 4 GIR package and a dedicated desktop where the test can open its own text fixture. It sends a contained click and keyboard events after you explicitly grant Remote Interaction.

```sh
/usr/bin/python3 tests/loopback.py build/nexting-linux-remote --file-frame-size 65536
/usr/bin/python3 tests/loopback.py build/nexting-linux-remote --desktop
/usr/bin/python3 tests/loopback.py build/nexting-linux-remote --input
/usr/bin/python3 tests/loopback.py build/nexting-linux-remote --clipboard
/usr/bin/python3 tests/native-owner-exit.py build/nexting-linux-remote
node tests/terminal-loopback.mjs build/nexting-linux-remote
/usr/bin/python3 tests/terminal-auth.py
```


For a dedicated logged-in Linux test session, the terminal loopback also accepts `--native-auth`. Use a sidecar-layout binary under `binaries/` with the real `terminal-host/native/linux/bin/{terminal-observer,terminal-password}` assets in its sidecar directory. Enter the target test account password only in the native masked dialog. The fixture checks the challenge verdict and does not exercise Cloud registration, account login or physical cross-device links.
