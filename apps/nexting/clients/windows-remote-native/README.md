# Windows native remote foundation

This independently runnable C++ executable proves actual Windows desktop capture
through two local WebRTC peers, H.264 encoding and decoding, and bidirectional
control/motion data channels. The `--serve` mode provides one owned native peer
over versioned inherited pipes, with immutable account/session/generation identity.
All readiness receipts remain `transportReady:false`. Local tests use no Cloud
login, production session, input injection, clipboard content, screenshot file or
production credential. Application/control-plane integration is separate.

## Build and verify

Requires Windows x64, MSVC C++17 Build Tools and the matching Visual C++ runtime.
First build the [no-device SDK from source](third-party/README.md). Set
`$sdk` to the resulting archive path and `$sha` to its verified SHA256.
From this directory in PowerShell:

```powershell
./scripts/build.ps1 -Archive $sdk -ArchiveSha256 $sha
./tests/arguments.ps1
./tests/dependency.ps1
./tests/bounds.ps1
./tests/smoke.ps1
node --test ./tests/protocol.test.mjs
./tests/input.ps1
./tests/host-input.ps1
./tests/audio.ps1
./tests/clipboard.ps1
./tests/file-channel.ps1 -VcVars 'C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat'
node --test ./tests/file-channel.test.mjs
```

`-Archive <path>` verifies a local archive before extraction. For a mirror
of the exact reference build, set `-ArchiveUrl <https://...>` or
`NEXTING_WINDOWS_WEBRTC_URL`. There is no default download server.
Source, output and dependencies stay under this directory; `.deps/` and
`out/` are ignored. The script compiles with `/W4 /WX /MD` and both ABI-critical
defines `LIB_WEBRTC_API_DLL` and `RTC_DESKTOP_DEVICE`. It copies the pinned DLL
beside the executable. Do not substitute a differently configured SDK.
The protocol uses the hash-pinned header-only nlohmann/json 3.11.3 parser.
The host role has a bounded `control`/`motion` input adapter backed by the
input foundation in [docs/input.md](docs/input.md). The signed host session
binds the input scope and epoch, the native worker derives the selected monitor
and virtual-desktop geometry from the real Windows desktop, and the controller
must report a decoded and presented frame before the native worker opens input.
The recorder tests use no desktop injection; the production adapter still
fails closed on secure desktops or when `SendInput` is unavailable.

The smoke test captures the first enumerated screen with the cursor excluded.
An interactive unlocked desktop is required. It creates no preview window and
keeps all I420 pixels in memory. It uses no ICE servers; candidate exchange is
limited to the two peers within this process. They may use this machine's local
interface addresses; this is a same-machine test, not a 127.0.0.1-only socket
binding. There are no external signaling or media destinations.
`protocol.test.mjs` additionally exchanges real SDP and ICE between two separate
worker processes and requires captured/encoded/decoded H.264 counters. Its
negative tests cover close/EOF during an offer, stale identity, malformed and
oversized input, candidate queue overflow, raw payload limits and lost stdout.

Success requires at least three captured, encoded and decoded frames, the
outbound RTP `codecId` resolving to `video/H264`, and an exact fixed test payload
received in each direction on each channel. `control` is ordered/reliable;
`motion` is unordered with `maxRetransmits=0`. Data delivery in this lossless
test does not measure packet-loss behavior. The CRC32 covers visible bytes of
all three decoded I420 planes, without printing pixels. Lossy encoding means it
is not expected to equal the captured frame CRC.

The deadline bounds native operation waits. A separate watchdog exits with
failure after the deadline plus five seconds if native cleanup blocks. A normal
receipt is emitted only after capture stops, renderers detach, peers/channels
close, native references release, the factory terminates, SSL terminates and
Winsock is cleaned up. The hard-timeout receipt says `cleanedUp:false`; process
exit reclaims OS resources. This receipt applies to `--loopback`; service-mode
hard exits have code 3 and cannot promise a pipe receipt. Neither result is
production readiness.

## Dependency provenance and packaging gate

Upstream wrapper: [webrtc-sdk/libwebrtc release m144.7559.09](https://github.com/webrtc-sdk/libwebrtc/releases/tag/libwebrtc.m144.7559.09)
(wrapper commit `5578089`, underlying WebRTC
`b1800a61db8320af5c14456c13622d8b85b1ed39`).

The reference archive `libwebrtc-win-x64-no-audio-devices.zip` is 8,378,546 bytes.
SHA256: `e492abd4c233ddd3cfd44eb13d66855d69737b9daa918b6055e8778135ef167f`.
DLL SHA256: `164e2b275d996f49387781f7514ba090f49f2959803d20ace8c31e8f89d75059`.

The worker exclusively uses the patched no-device factory. The original upstream
archive (`55bde168…6551d`) is retained only for the separately staged Phase 0
diagnostic, which reproduces microphone opening and is not a normal regression
test. Production/tests use the custom archive above.

JSON parser: [nlohmann/json v3.11.3](https://github.com/nlohmann/json/releases/tag/v3.11.3),
`single_include/nlohmann/json.hpp` SHA256
`9bea4c8066ef4a1c206b2be5a36302f8926f7fdc6087af5d20b417d0cf103ea6`, matching
the upstream published checksum. Its MIT license is in `third-party/json.LICENSE`.

`third-party/libwebrtc.LICENSE` and `third-party/libwebrtc.NOTICE` reproduce the
matching wrapper notices. The custom SDK archive also contains the pinned
upstream target-based license inventory (`LICENSE.md`) and WebRTC patent notice.
The native build stages these under `out/licenses`, and desktop packaging
includes them alongside its runtime. The matching Visual C++ runtime remains
required; no compiled dependency is committed to git. Rebuild inputs, patch
rationale and commands are in [third-party/README.md](third-party/README.md).

Two Windows embedding details were verified against matching source: the
wrapper does not initialize Winsock (without `WSAStartup` sockets fail with
10093 and no ICE candidates); its data-channel `state()` field is uninitialized
before the first event, so the worker observes events and received messages.

## System output audio

`peer.create` accepts an optional host-only `audio:true|false` derived from the
signed claim; omission means false. Controllers cannot set it. An enabled host
adds one send-only Opus track (`windows-system-audio`) on stream `screen`.
WASAPI process loopback excludes this worker and descendants; it does not exclude
a separate Tauri UI. On unsupported systems it falls back to the default render
endpoint, reopening when that endpoint changes. Windows process loopback requires
build 20348 or later. Neither path activates a capture endpoint or microphone.

Audio is 48 kHz, 16-bit mono in 10 ms blocks. A 120 ms queue drops the oldest
block when full and sends silence on underflow. Capture never waits for WebRTC.
There are at most three retries after a failed initial capture attempt; audio
failure remains separate from video/input. Teardown disables delivery before
joining capture and releasing tracks. No audio content is written to disk/logs.
`tests/audio.ps1` requires decoded non-silent tone output plus H.264, validates
scope/teardown, and samples the exact worker's microphone ConsentStore key.
Installed use, route changes and the unmuted fallback are not covered by it.

## Clipboard sync

`peer.create` accepts an optional host-only `clipboard:true|false` derived from
the signed claim; omission means false and controllers cannot set it. Only an
enabled host starts a listener thread (message-only window +
`AddClipboardFormatListener`), records the current clipboard digest as the
baseline, opens the ordered/reliable `clipboard` data channel (id 3) and queues
`clipboard.hello`. Wire format and limits follow `RemoteClipboard.swift` of the
remote-control Swift package. Pure logic lives in `src/clipboard_protocol.hpp` (codec,
SHA-256, base64, reassembly, echo guard, sans-IO session) and is tested by
`tests/clipboard.cpp` without Win32; `src/clipboard_win32.hpp` owns all
clipboard I/O on its own thread.

- Reads: `CF_UNICODETEXT` (UTF-8, preferred when present), the registered `PNG`
  format, otherwise `CF_BITMAP` re-encoded to opaque PNG through WIC. Content
  carrying `ExcludeClipboardContentFromMonitorProcessing`, `Clipboard Viewer
  Ignore` or `CanIncludeInClipboardHistory`=0 (password managers) is never read
  further or sent. Oversize content sends `clipboard.skipped` (`too_large`).
- Writes: verified (length + SHA-256) text as `CF_UNICODETEXT`; PNG as the
  registered `PNG` format plus a white-composited 32-bit `CF_DIB`. Every write
  answers with `clipboard.result`; the listener's own observation of it is
  suppressed by the echo guard.
- Sending yields to input: frames are drained from the main loop only while the
  channel's `buffered_amount` is at most 256 KiB, at most 16 per tick; a transfer
  without progress for 10 s, or without a result within 20 s, counts as failed.
- `peer.clipboard` is emitted on change with `state:"waiting"|"available"|
  "unavailable"` and `sent,sentBytes,received,receivedBytes,rejected,skipped,failed`.
  Content, digests and change ids are never emitted or logged.

## Version 1 owned pipe protocol

Launch `nexting-remote-native.exe --serve` with inherited stdin/stdout **pipes**,
not a terminal or a remotely reachable socket. Use UTF-8 NDJSON. One process
owns exactly one identity and one peer; `peer.close` exits the process. Node
owns the opaque generation and starts a new worker for a new generation.

Every command has these fields. Unknown fields and duplicate JSON keys fail
closed. String limits are UTF-8 byte limits; NUL is forbidden.

| Field | Contract |
| --- | --- |
| `version` | Integer `1` |
| `type` | A command from the table below |
| `requestId` | Unique within this worker, 1–64 bytes, ASCII letters/digits or `_.:-`; at most 4096 requests per worker |
| `accountId` | 1–128 bytes |
| `sessionId` | 36-character UUID |
| `generation` | Opaque string, 1–64 bytes; compared exactly, never numerically |

Identity binds only after a fully validated `peer.create`; all later commands
require that exact tuple. Stale tuples trigger `identity_mismatch`, stop local
capture/peer resources, and exit 2. The error uses the bound identity, never the
stale supplied tuple. Identity matching does not authenticate a remote account:
only the trusted Node owner may create a worker after validating its signed claim.

| Command | Additional fields and result |
| --- | --- |
| `peer.create` | `role:"host"\|"controller"`, `iceServers:[{urls:string[],username?:string,credential?:string}]`; host requires `capture:{fps:1..60}`, controller forbids capture. An optional host-only `input:{inputEpoch,inputApproved}` binds the signed input scope. Optional host-only booleans `audio` and `clipboard` bind those signed scopes (omission means false). The native worker derives the selected monitor and virtual-desktop geometry and emits it in `peer.created.capture`; it consumes bounded JSON from `control` and `motion` only after `peer.inputGate` and both channels open. Emits `peer.created` with `transportReady:false`. The host captures the first screen. |
| `peer.inputGate` | Host only readiness pull. `inputEpoch` must match the create request. The native worker derives readiness from scoped input, open channels, real captured frames and `OpenInputDesktop`; controller first-frame presentation remains controller-local. It emits `peer.inputConfigured:{inputEpoch,ready}` asynchronously and sends `controlReady`/`controlUnavailable` on `control`. |
| `peer.offer` | Host only. Creates **and applies** a local offer, then emits `peer.description` with `descriptionType:"offer",sdp`. |
| `peer.setDescription` | `descriptionType:"offer"\|"answer",sdp`. Applies a **remote** offer to a controller or remote answer to a host; emits `peer.descriptionApplied` with `descriptionType`. |
| `peer.answer` | Controller only after a remote offer. Creates and applies its local answer, then emits `peer.description` with `descriptionType:"answer",sdp`. |
| `peer.addCandidate` | `candidate,sdpMid:string,sdpMLineIndex:0..65535`. Emits exactly one receipt: `peer.candidateQueued` before remote SDP, or `peer.candidateSubmitted` if remote SDP already exists. Queued candidates flush internally after remote SDP with no second receipt. Native `AddCandidate` returns void: submitted is not an ICE acceptance or connectivity receipt. |
| `peer.close` | Stops capture, detaches rendering, closes the peer/channels, releases factory and socket resources; emits `peer.closed`, then exits 0. |

All peer events include the immutable identity, version and `requestId`.
Command responses echo their request ID; unsolicited events and EOF closure use
`requestId:null`. There is no startup greeting: `peer.created` is initialization
evidence. Other unsolicited events are:

| Event | Fields |
| --- | --- |
| `peer.candidate` | `candidate,sdpMid,sdpMLineIndex`; native locally generated ICE |
| `peer.state` | `state:"new"\|"connecting"\|"connected"\|"disconnected"\|"failed"\|"closed"` |
| `peer.media` | `capturedFrames,encodedFrames,decodedFrames,codec,transportReady:false`; codec is a string (empty before RTP codec evidence), sampled counters, no pixels or presentation claim |
| `peer.audio` | `state:"disabled"\|"starting"\|"running"\|"failed"`, `captureMode:"none"\|"process"\|"endpoint"`, fixed `error` (`none` normally), `capturedFrames,audibleFrames,packetsSent,bytesSent,decodedFrames,decodedAudibleFrames`; frame counts are 10 ms blocks, no sound content. Audio failure does not close video/input. |
| `peer.clipboard` | Only for a `clipboard` host: `state:"waiting"\|"available"\|"unavailable"`, `sent,sentBytes,received,receivedBytes,rejected,skipped,failed`; emitted on change, never content. Clipboard failure does not close video/input. |
| `peer.error` | `code,fatal:true`; then teardown, `peer.closed` when output remains usable, exit 2 |

When the optional host input object is active, `controlReady` and
`controlUnavailable` are sent as versioned JSON on the reliable `control`
channel. Reliable events (`keyboard.key`, `keyboard.text`, `pointer.button`,
and `input.releasedState`) are rejected on `motion`; motion events are rejected
on `control`. Identity, epoch, display, sequence, JSON size, and key/button
limits are enforced by the shared input session. Channel close, peer loss, EOF,
and worker close invalidate the session and release every held input through the
same ledger before native peer teardown.

Before an identity is bound, errors use only
`{version:1,type:"worker.error",code,fatal:true}`. Error codes are fixed literals:
`invalid_message`, `unsupported_version`, `message_too_large`, `queue_overflow`,
`identity_mismatch`, `operation_in_progress`, `invalid_state`,
`native_initialize_failed`, `capture_unavailable`, `h264_unavailable`,
`invalid_candidate`, `candidate_queue_full`, `operation_timeout`,
`description_failed`, `stats_failed`, `native_state_failed`,
`output_unavailable`, `native_operation_failed`. No native error text, SDP,
candidate/IP, TURN credential, token or pixel content is logged in errors.

Bounds: JSON line at most 6,400,000 bytes excluding LF (enough for JSON escaping
of 1 MiB SDP); nesting depth at most 16; raw SDP at most 1,048,576 bytes; raw
candidate at most 16,384 bytes; `sdpMid` at most 256 bytes and may be empty;
128 candidates may wait for remote SDP. The SDK accepts at most **eight total
ICE URLs**, after flattening all servers; each URL is 1–2048 bytes and has a
`stun:`, `stuns:`, `turn:` or `turns:` prefix. Username is at most 512 bytes,
credential at most 2048 bytes; TURN requires both to be nonempty. URL hosts,
IPv6 literals, transport queries and ports 1–65535 are validated before SDK use.
The pinned factory can return a wrapper with a null native peer: a bounded
asynchronous throwaway CreateOffer probe must succeed before any state/track
API or initialization receipt. This offer is never applied or signaled.
An empty ICE list is for
local tests; the production Node caller must require nonempty validated servers.
Node must explicitly negotiate/clamp a requested 120 fps profile to supported
1–60 fps instead of advertising that the native worker accepts 120 fps.

The reader polls only available bytes, checks the line bound before appending,
and processes at most 64 KiB per iteration with a queue of at most 32 lines.
The separate output writer has a queue of at most 64 lines / 12,800,000 bytes,
plus its one in-flight line. A five-second blocked output fails closed. Every
SDP operation (creation plus local application, or remote application) and stats
request has a ten-second deadline. EOF and `peer.close` are handled without
awaiting pending SDP/stats callbacks; they stop local resources first. Callback
promises outlive cancellation, but cannot emit after the main loop stops.

A watchdog bounds an unresponsive native call to 15 seconds and cleanup/final
pipe drain to five seconds. It exits with code 3 without blocking on stdout.
Normal EOF exits 0; malformed trailing partial JSON at EOF exits 2. Node should
still own a kill-on-close Job Object and close the inherited pipes on owner
death; the native reader treats a broken input pipe as EOF. SIGKILL/forced
termination relies on Windows reclaiming process-owned capture/network handles.

Keep factory initialized, session negotiated, first decoded frame, first
presented frame and input-ready as distinct evidence. The controller's
`requestVideoFrameCallback` sends `controlReadyRequest` as a readiness pull;
only the authenticated host session can turn that into `peer.inputGate`. The
native worker opens input only after real capture, both channels and a live
interactive desktop, while invalidating on lock, topology, capture or peer
loss. First-frame presentation is never sent as host proof.

The desktop has a tested Node owner, physical-machine/account-generation
binding, authenticated signaling adapter and the production host/controller
presentation barrier. The remaining acceptance work is cross-device Windows ↔
Mac/iOS LAN and TURN interoperability, which requires those separate devices
and credentials; local native H.264 and input-ledger tests do not claim that
external path.
