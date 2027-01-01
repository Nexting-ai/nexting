# Nexting Remote WebRTC supply chain

The repository holds the version pins, four product patches and the build
scripts. Compiled libraries are never committed. Windows uses a different
wrapper of the same source, see `third-party/README.md` of `windows-remote-native`.

Nexting Remote keeps every native WebRTC symbol behind
`NextingRemoteWebRTC`. Product targets and the shared wire protocol must never
import `LiveKitWebRTC` or `WebRTC` directly.

## Pinned provenance

Development and test builds resolve the exact Swift package release
`livekit/webrtc-xcframework` `144.7559.11`. Its chain is:

- Swift package commit
  `46f2af86f06b9a8a9158d37cadda5cb5a214e4c4`;
- package binary checksum
  `07c5caf718058af3c528dcabd257298c40e5a8527e4fb9f47c48336ba5899853`;
- `webrtc-sdk/webrtc-build` recipe tag `m144.7559.11`, commit
  `440d978c6f8f6a89d53c6f8ac0d096a7b44f73e5`;
- `webrtc-sdk/webrtc` source commit
  `39d2180660d43d2e1630e564e3afe1c1fb72746e`.

`Package.resolved`, `webrtc-build.version`, and `webrtc.version` independently
pin those three layers. A dependency update must review the source and recipe
ranges, `DEPS` changes, patches, security fixes, and binary checksum.

The checked-in package is suitable for local development and CI. Release
artifacts must be rebuilt from the pinned source through the pinned
`apple_prefixed` recipe, because the product imports the namespaced
`LiveKitWebRTC` module and `LKRTC*` symbols. A generic upstream
`WebRTC.framework` is not a compatible replacement.

The repository intentionally does not store the multi-gigabyte source checkout
or binary XCFramework.

The Android build sets `rtc_use_h264=false`: H.264 and H.265 run on the
encoder and decoder of the phone (MediaCodec), no software H.264 codec is inside.

### Android public development build

For a new development checkout, run this in the repository root. It needs no login:

```bash
python3 scripts/prepare-webrtc-android.py --download
python3 scripts/prepare-webrtc-android.py --verify-upstream apps/nexting/android/remote-webrtc/vendor
```

This uses the [upstream Android SDK](https://github.com/webrtc-sdk/android)
from Maven Central. The size and SHA256 in `android/artifact.json` are checked
before loading the archive. Use `--upstream-file /path/to/android-144.7559.15.aar`
for an offline copy. This SDK does not include the custom patches below.
Keep the two builds in separate directories with `--destination`.

### Android controlled build

The custom build has separate source, archive and AAR pins. Provide a local
build or a mirror you operate. Preparation verifies a supplied archive before unpacking its exact five
files, then checks the source, recipe, tool and product-patch provenance.
`--download --url <mirror>` takes the same archive from a mirror, `--archive /absolute/path/to/file.zip`
from disk. The checksums stay the same in every case.

`scripts/build-webrtc-android.py` uses the same source and recipe pins, the
reviewed product patches, and a pinned `depot_tools` revision. It builds
arm64-v8a, armeabi-v7a, and x86_64 in an explicitly selected Docker context.
It never installs the product or changes the default Docker context.

```bash
python3 scripts/build-webrtc-android.py \
  --recipe /absolute/path/to/webrtc-build \
  --output /absolute/path/to/new-android-artifacts \
  --docker-context your-isolated-build-context
python3 scripts/prepare-webrtc-android.py \
  --artifacts /absolute/path/to/new-android-artifacts
```

Preparation validates source/recipe/tool pins, product patch hashes, AAR hash,
all required native ABIs and notices, then creates an ignored local Maven
repository in `remote-webrtc/vendor` of the Android app; `--destination` selects another folder. Notices and the exact provenance
manifest are packaged as application assets. Android native symbols remain in
the `remote-webrtc` wrapper module. A Java API-only compiler check is useful
during source build, but is neither a native runtime nor a device test receipt.

When rebuilding or updating the dependency, review and update `android/artifact.json`
with the new artifact hashes before preparing it. An arbitrary manifest's own
checksum is insufficient. Publish the verified bundle to the pinned
dependency release before merging an application change that requires it.

## Verify and build

Clone `webrtc-sdk/webrtc-build`, detach it at `webrtc-build.version`, and verify
the source mapping without downloading Chromium:

```bash
bash scripts/build-webrtc-apple.sh --verify-only \
  --recipe /absolute/path/to/webrtc-build
```

An optional existing `webrtc-sdk/webrtc/src` checkout can be independently
checked:

```bash
bash scripts/build-webrtc-apple.sh --verify-only \
  --checkout /absolute/path/to/webrtc/src
```

For a clean release build:

```bash
bash scripts/build-webrtc-apple.sh \
  --recipe /absolute/path/to/webrtc-build \
  --output /absolute/path/to/artifacts/LiveKitWebRTC.xcframework
```

The pinned recipe fetches the pinned source, applies the reviewed Apple prefix
patch, builds Apple slices, and creates `LiveKitWebRTC.xcframework`. The wrapper
refuses a dirty or wrong-revision recipe, validates the recipe-to-source
mapping, and refuses to overwrite an output.

The first controlled build prints a deterministic XCFramework tree SHA-256.
Record it in release provenance. Reverification must supply that approved value:

```bash
WEBRTC_EXPECTED_SHA256=approved-tree-hash \
  bash scripts/build-webrtc-apple.sh --verify-only \
  --output /absolute/path/to/artifacts/LiveKitWebRTC.xcframework
```

Release CI must run source build, artifact verification, protocol tests,
reconnect/TURN tests, and physical Apple-device tests. The published
Swift-package binary is not itself a release provenance substitute.

## Licensing

WebRTC source is BSD-licensed and includes a separate patent grant. Binary
redistribution must reproduce its license notices plus notices for dependencies
resolved by the pinned `DEPS` file. Copy the source `LICENSE`, `PATENTS`, and
generated third-party notices into app acknowledgements during packaging. Legal
review remains a release gate.

Primary references:

- https://github.com/livekit/webrtc-xcframework/releases/tag/144.7559.11
- https://github.com/webrtc-sdk/webrtc-build/releases/tag/m144.7559.11
- https://github.com/webrtc-sdk/webrtc/commit/39d2180660d43d2e1630e564e3afe1c1fb72746e
- https://webrtc.googlesource.com/src/+/main/docs/native-code/ios/

## H.265 / HEVC capability

The pinned source and published binaries already include H.265: the Apple
XCFramework exports `LKRTCVideoEncoderH265`/`LKRTCVideoDecoderH265` (VideoToolbox)
plus `RtpPacketizerH265`/`VideoRtpDepacketizerH265`; the Android AAR includes the
H.265 packetizer/depacketizer and MediaCodec H.265 in `HardwareVideoDecoderFactory`.
No rebuild or product patch is required. The Apple default encoder factory
creates but does not list H.265; `FrameMarkerVideoEncoderFactory` adds it only
for HEVC sessions. The upstream H.265 encoder has no counterpart to patch 0002's
H.264 starvation rebuild or frame-drop callback; the application falls back to
H.264 on sustained HEVC no-output instead. Adding a new file under `patches/`
changes the Android provenance hash set and requires a rebuilt, republished AAR.

## Answerer candidate-pool fix

The pinned source discards the candidate pool during local-answer application
before `MaybeStartGathering()` can take it. Authenticated coturn regression
reproduces a release and new Allocate with identical credentials. The reviewed
`patches/0001-consume-answer-ice-pool-before-discard.patch` moves only that cleanup
after synchronous gathering, preserving observer-before-candidate ordering and
remote-answer cleanup. No provisional SDP, retry, new socket or protocol message
is introduced. `scripts/apply-webrtc-patches.py` checks the source revision and
applies the patch idempotently; mismatched source fails before compilation.
Both Apple release and diagnostic build scripts apply the product patch.

**The published 144.7559.11 binary does not contain this fix.** Development/CI
may still use that binary, but a fixed device artifact must select the rebuilt
XCFramework through `NEXTING_DIAGNOSTIC_WEBRTC_FRAMEWORK=/absolute/path/...` while
resolving/building the local Swift package. Verify the packaged framework hash
against that rebuilt artifact, not only the app's source commit. The diagnostic
build includes native RTP timing and mapping evidence in addition to the same
product patch; its manifest records both patch hashes.

Device delivery must verify the SDK manifest **and the actual embedded binary**.
Use a fresh DerivedData directory when changing the selected XCFramework;
Xcode's cached Swift package resolution is not a provenance receipt. Set
`NEXTING_WEBRTC_MANIFEST` to the manifest produced with that framework.
The release builder writes `<XCFramework path>.manifest.json`; the diagnostic
builder writes `manifest.json` in its output directory.
Run this check before packaging or installing an app that embeds the framework:

```bash
python3 scripts/remote-diagnostics/verify-framework.py \
  --framework "$NEXTING_DIAGNOSTIC_WEBRTC_FRAMEWORK" \
  --manifest "$NEXTING_WEBRTC_MANIFEST" \
  --app /absolute/path/to/YourApp.app --platform ios > webrtc-app-proof.json
```

Use `--platform macos` for a Mac bundle. Omitting `--app/--platform` verifies
the SDK before building. The gate compares repository source/recipe/patch pins,
all SDK file hashes, and the embedded Mach-O UUID/architecture/code/data sections.
Re-signing changes `__LINKEDIT`, so whole-file equality is not required. A matching
manifest is provenance, not behavioral proof: retain the native answer-pool probe
receipt too. The script never installs or launches an app.

Run the real SDK regression (UDP and TCP TURN, cellular relay selection,
bidirectional reliable/disposable channels, changing video and allocation reuse):

```bash
/usr/bin/python3 scripts/remote-diagnostics/answer-pool-probe.py \
  --framework /absolute/path/to/LiveKitWebRTC.xcframework \
  --output /absolute/path/to/new-probe-directory
```

Omitting `--framework` tests the selected default binary and is expected to fail
the allocation-reuse assertions on the unpatched release. Each run owns and
stops a loopback coturn, creates synthetic pixels only, and writes timing and
allocation evidence locally. It does not measure a carrier path or install apps.

## Screen transport recovery

`patches/0002-screen-transport-recovery.patch` couples FlexFEC, bounded capacity
rediscovery, accepted-estimate retention, congestion-window anti-windup,
hardware encoder recovery, and fresh-keyframe queue replacement under
`Nexting-ScreenTransportRecovery/Enabled/`. The application enables this one key;
the published binary does not implement it. Source FPS, size, bitrate floor,
low-latency hardware mode and normal congestion reductions remain intact.

Build and run the focused native regression target from the pinned, prefixed
source checkout (no framework installation):

```sh
bash scripts/test-webrtc-screen-recovery.sh /absolute/path/to/webrtc/src \
  /absolute/path/to/isolated-native-test-output
```

Keep that output separate from SDK builds: its GN arguments disable protobuf.
All native product
patch hashes must match the manifest and embedded binary before any approved
installation. Do not substitute an experimental Mac-only SDK.

`patches/0003-bound-screen-alr-delay-backoff.patch` handles delay overuse while
screen traffic is application-limited and a fresh native pacer observation shows
at most 100 ms of queued media. Missing, stale or backlogged queue evidence
retains normal fast congestion backoff. Sparse picture throughput cannot collapse
the established budget by more than half in one feedback window, or bypass that
window to repeat the cut on each acknowledgement. Sustained overuse still halves
the budget each RTT (at most 200 ms); busy traffic, loss and RTT limits retain
their normal behavior. This changes neither the 32 kbit/s floor nor the profile
ceiling. The focused native target includes upstream AIMD tests and transient,
sustained, unflagged and receive-side regression cases, plus native controller
feedback tests for empty, backlogged, missing and stale queue observations.

`patches/0004-restart-screen-estimate-after-outage.patch` restarts send-side
estimation after a transport outage. When media was sent but no transport
feedback arrived for at least 2 s (and two RTTs), the first feedback after the
outage resets the estimators like a new route, at the application's configured
start rate instead of the weak path's acknowledged rate, and runs the normal
initial exponential probes. The reseed opens a fresh loss epoch (patch 0002),
so packets reported lost from the outage cannot pull the estimate back. Slow but continuous feedback, an idle sender and the unflagged
controller keep upstream behavior. Without it, recovery depended on whether an
ICE restart happened to reseed at the start rate; otherwise the estimate stayed
at the 300 kbit/s floor and the encoder output ~1 FPS for 10+ seconds. Its
regression target is `nexting_outage_restart_unittests`.
