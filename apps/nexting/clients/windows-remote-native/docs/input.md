# Windows input foundation and host channel adapter

`src/input.hpp` is a C++17 header-only input translator and scoped state machine.
The host role uses `src/host_input.hpp` to feed bounded `control` and `motion`
data-channel messages into that state machine after the signed host session,
native capture, presented-frame receipt and interactive-desktop checks pass.
Display switching and secure-desktop support remain separate live gates.

## Ownership and integration contract

The Node host remains authoritative for account, session, connection generation,
approved scopes, and input epoch. Construct one `Session` with an immutable
`Identity {account, session, generation}` and a `Sink` that outlives it. Serialize
all methods on one owner thread. The module does not authenticate identities.
The `source` passed to `apply` comes from the authenticated channel binding,
never from an untrusted JSON field. The native worker binds the selected source
id and physical geometry while creating the host capture.

`begin(epoch, display, virtualDesktop, gate)` requires valid geometry and all five
explicit gate values: approved view scope, approved input scope, media readiness,
frame presentation evidence, and an interactive input desktop. These values are
external evidence; this module never infers them from a successful API call.
Every begin attempt first invalidates the old active binding and attempts release.
A failed begin leaves input closed. New successful begins require a strictly newer
input epoch (bounded to JavaScript's maximum safe integer).

On media/focus/desktop/approval/display loss call `invalidate()` or `setGate` with
a denied gate immediately, before any network await. A true gate alone cannot
reopen input. A fresh `begin` and epoch are required. Account/session/generation
replacement calls `stop()` and creates a new instance. `stop` is terminal; the
old instance cannot be rebound. The destructor also attempts release.

The native press ledger records potential downs before submission. It emits key
and button ups unconditionally on invalidation, even after input is disallowed.
Failed ups remain in `pendingReleases()` for retry; repeated invalidate/stop calls
retry them and begin refuses to activate while releases remain. Releasing a key
precedes releasing its synthetic chord modifiers. Callers must surface nonzero
pending releases and injection failures; an OS rejection cannot be represented as
successful physical release. Destruction attempts cleanup but cannot guarantee an
OS-delivered release or preserve a retry ledger beyond object lifetime.

`Win32Sink` is the opt-in adapter for `SendInput` and `GetPhysicalCursorPos`. Tests
instantiate only `Recorder`. Input integrity/UIPI, lock screen and UAC secure
input desktops can prevent normal-user injection. The adapter's return value is
submission evidence, not application receipt or secure-desktop capability.

## Wire and translation

The `control` and `motion` data channels accept the same bounded UTF-8 JSON
input in either text or binary WebRTC frames. Swift's native controller sends
binary frames; Electron and the current Android native controller send text.
The frame flag is not an input authorization or schema check. Both forms pass
the same decoder, channel-kind validation, readiness, identity, epoch, display
and sequence fences. Arbitrary binary data and non-input messages remain
rejected; file and clipboard traffic keep their separate channel owners.

The reference is `RemoteInput.swift`, `RemoteComputerKeyboard.swift`,
`RemoteDisplays.swift`, `RemoteScrollWheelPolicy.swift`, and `HostInputInjector.swift`
from the Swift package (`NextingRemoteProtocol` and `NextingRemoteMac`).

The bounded JSON decoder accepts the seven injectable Mac kinds: `pointer.move`,
`pointer.absolute`, `pointer.button`, `pointer.scroll`, `keyboard.key`,
`keyboard.text`, and `input.releasedState`. It requires Mac Codable's sequence,
pressed arrays and modifiers as the bare raw number Swift encodes for the
`RemoteKeyModifiers` OptionSet (the legacy `{ "rawValue": N }` object is also accepted). Optional fields may
be omitted or null. Generation is optional for ordinary Mac events because the
trusted transport supplies the immutable generation; if present it must match.
Released-state snapshots require a nonempty matching generation. Every applied
event requires the active input epoch. Reliable and motion lanes have separate
strictly increasing UInt64 sequence counters, matching Mac host injection.
Cumulative motion totals recover intervening lost disposable samples; for
`pointer.scroll` the same `motionX/motionY` pair carries total scroll travel
(`input.scroll-total.v1`), and a repeated total injects nothing.

Limits include 65,536 wire bytes, 4,096 UTF-8 text bytes, 32 pressed keys, eight
reported buttons, 64 generation bytes, 256 display-ID bytes, finite coordinate
pairs and normalized coordinates in [0,1]. Windows additionally bounds coordinate
magnitudes at 1e9, nesting depth at 12, and rejects duplicate JSON object keys.
Unsupported display/clipboard/agent kinds return `unsupported_kind`: they need
separate owners and must not be silently treated as input. They are not
implemented by this foundation. Buttons are left, right and middle only.
Malformed, oversized, stale, unscoped or unsupported events emit no input.

Carbon ANSI physical keys map to Windows set-1 scan codes and corresponding VKs.
Navigation, keypad and right-side modifiers preserve extended-key flags. F13-F20
use VK fallback because standard set-1 scans are not portable. Command maps to
Windows; Option maps to Alt; Control and Shift retain their meanings. This is
physical-key translation, not a claim of macOS shortcut equivalence. Unicode text
uses UTF-16 `KEYEVENTF_UNICODE` pairs, including supplementary characters. Input
layout determines physical key output; committed text bypasses physical mapping.

Unknown Carbon codes (including standalone Fn, JIS-only keys and keypad equals)
return `unsupported_key`. The Fn modifier is accepted only as metadata on F1-F20;
there is no synthetic Windows Fn key. The caps-lock *key* toggles Windows Caps Lock,
but on key-down the caps-lock *state modifier* returns `unsupported_modifiers`; the module does
not guess the existing host toggle state. Other unknown modifier bits also fail on
key-down. Key-up ignores modifier metadata, matching the Mac host, so changing
Caps Lock or Fn state cannot strand an already accepted key. Identity, epoch,
sequence and key-code validation still apply to key-up.
Synthetic chord modifiers remain held while their associated keys remain held;
explicit modifier keys and synthesized ones share the native release ledger.

Display rectangles and virtual-desktop bounds must be unvirtualized **physical
pixels**, including negative monitor origins. The future host must obtain these
in a per-monitor-DPI-aware context and refresh on topology/DPI/capture changes.
`encodedWidth`/`encodedHeight` are the advertised input canvas dimensions, which
can differ from display pixels or actual decoded resolution. Never supply CSS,
DIPs, or independently scaled monitor origins. Conversion scales canvas pixels to
physical pixels, clamps to the last pixel of the selected monitor, then normalizes
the virtual desktop to [0,65535] with `MOUSEEVENTF_ABSOLUTE|MOUSEEVENTF_VIRTUALDESK`.
Normalized positions take precedence when supplied. Relative input starts from
the actual physical pointer, or the selected monitor center if it lies elsewhere.
Explicit coordinates on reliable button-up are submitted as one combined absolute
move and button release so a lost final motion packet cannot discard the drag
endpoint. A failed combined submission retains the button release ledger for
unconditional cleanup; that fallback cannot promise the intended drop position.
No display enumeration or display marker/presentation barrier is implemented here.

The Mac UI wheel step is 20 points. The Windows policy maps that to 120 wheel
units (one notch), carries sub-unit remainders, and maps positive vertical to up
and positive Mac horizontal to left. Per-axis bursts clamp at 120,000 units and
discard excess so a large sample cannot leave a delayed scroll backlog. This is
an explicit Windows compatibility policy; application-specific pixel scrolling
and real-device scroll feel still require interoperability validation.

## Verification

Run `tests/input.ps1` from PowerShell. It verifies the existing pinned nlohmann
3.11.3 header SHA256, compiles with MSVC C++17 `/W4 /WX`, links User32, and runs
only the recorder fixture. It downloads nothing and injects no user desktop input.
Default MSVC environment: `C:\NextingBuildTools\VC\Auxiliary\Build\vcvars64.bat`.

The recorder suite covers 83 checks: Carbon mapping, Unicode, DPI/negative-origin
geometry, bounded decoding, duplicate/depth limits, identity/epoch/sequence gates,
all five required approval/media/desktop conditions, chords and release order,
cumulative motion recovery, wheel direction/limits, stopped-instance reuse,
RAII cleanup, key-up with changed Caps Lock/Fn metadata, positional button-up,
and retained/retried release failures. Targeted RED-to-GREEN runs
first exposed missing behavior, then the gate reconfiguration, modifier-release
order, and wheel backlog edge cases. No live app input, remote account session,
installation, capture, or secure-desktop test was performed.

### Cross-controller framing regression

Run `tests/host-input.ps1` on Windows with the same MSVC environment. Its
Recorder suite submits production Swift mapper/codec fixtures as both binary
and text frames and compares native mouse events. It covers single/double
clicks, trackpad/direct-touch drags, right click, normalized release endpoints,
malformed/oversized/non-input payloads, lane and scope rejection, duplicate
sequences across frame formats, lifecycle releases and injection-failure cleanup.
It never instantiates `Win32Sink` or injects input into the desktop.

The committed `tests/fixtures/swift_input.hpp` comes from the real Swift
`RemoteControllerGestureMapper` and `RemoteInputCodec`, with only JSON key
ordering canonicalized. To regenerate and check it on a Mac, from the repository
root (requires the project's Swift toolchain):

```sh
mkdir -p clients/windows-remote-native/out/fixtures
swiftc remote/Sources/NextingRemoteProtocol/*.swift \
  clients/windows-remote-native/tests/fixtures/GenerateInputFixtures.swift \
  -o clients/windows-remote-native/out/fixtures/generate-input-fixtures
clients/windows-remote-native/out/fixtures/generate-input-fixtures \
  > clients/windows-remote-native/out/fixtures/swift_input.hpp
diff -u clients/windows-remote-native/tests/fixtures/swift_input.hpp \
  clients/windows-remote-native/out/fixtures/swift_input.hpp
```

Recorder success proves adapter/translation behavior, not Windows ABI, actual
`SendInput` acceptance or target-application response. Cross-device acceptance
still requires version-bound iOS/Windows builds, both mobile modes, real click
and drag outcomes, and an iOS-to-Mac regression. Do not infer host injection
from a locally predicted phone cursor or a controller send receipt.

Win32 references:
- [SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput)
- [MOUSEINPUT](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-mouseinput)
- [KEYBDINPUT](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-keybdinput)
