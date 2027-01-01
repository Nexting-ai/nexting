# Windows application Computer Use

`nexting-computer-use.exe` is a private Windows UI Automation adapter for the
shared local Computer Use tools. It has no network listener, WebRTC dependency,
global mouse/keyboard injector, clipboard input or activation API. A harness
account lane owns its inherited stdin/stdout; EOF disposes its bindings. The
Windows harness authenticates its master token, account, source device and
full-access native paper before calling this worker.

Build on Windows with MSVC and the Windows SDK:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/build.ps1
node --test tests/native.test.mjs
$env:NEXTING_UIA_EXPIRY_FIXTURE='1'
node --test tests/native.test.mjs
```

The build accepts `-VcVars` and `-JsonHeader`. It verifies the existing nlohmann
3.11.3 header from `../windows-remote-native/.deps/json.hpp`; its MIT notice is
already packaged with the Windows native dependencies. No downloads occur.
Stage `out/nexting-computer-use.exe` at
`sidecar-runtime/binaries/nexting-computer-use.exe`. `/MT` avoids a separate MSVC
runtime DLL. `out/app-control-fixture.exe` is test-only and must not be packaged.

The inherited pipe uses UTF-8 NDJSON, at most 2 MiB per message. Requests carry
`v:1`, a string `id`, `op`, and operation fields. Replies echo `v`/`id` and carry
`ok` plus the same app-control payload as the Mac backend:

| Operation | Behavior |
| --- | --- |
| `app_targets` | List visible running apps; exact executable name or PID filters their windows and exposed browser documents. Discovery IDs expire after 60 seconds. |
| `app_begin` | Bind an observed process incarnation, window and optional document; duration 60–3600 seconds. |
| `app_capture` | Up to 400 controls, 2000 traversed nodes and depth 20; 2-second traversal budget, optional query, fresh single-use frame valid for 30 seconds. |
| `app_act` | One observed `press` action (`invoke`, `toggle`, `select`, `expand`, `collapse`, `increment`, `decrement`) or non-web editable `set_value`. Range actions apply one advertised small step. Validate identity, current values/states and window/document ancestry before delivery. |
| `app_end` | Release the exact session, including when its target disappeared. |
| `app_hello` | Positive active-session/absence evidence; no input or observation. |

Password nodes expose neither their value nor actions/children. Disabled and
unsupported controls have no actions. Selection and toggle states are observed
and participate in stale-control validation. Foreground-window changes caused
by a provider move the session to `needs_human`; accepted delivery always needs
fresh observation to establish task success. Native drag, raw key shortcuts and
coordinate actions are unsupported, matching the local app-scoped contract.

Optional JPEGs use target-HWND `PrintWindow` and WIC, bounded to 16 million
source pixels and the requested 800–1600 pixel output edge. Minimized,
unsupported and oversized windows return `screenshotUnavailable`; there is no
screen-pixel fallback. For an exposed browser document, select its window for
native images or use the shared DOM route for exact page images. GPU-only apps
may not implement `PrintWindow`; native image support is therefore app-dependent.
Protected/elevated Windows UI is not granted by this adapter and remains an
explicit limitation. It does not request UIAccess, elevation or OS settings.

UIA runs in a non-window-owning COM MTA. Provider connection/transaction waits
are bounded where supported, and an independent 10-second operation/output
watchdog exits a stuck worker. The Node owner additionally bounds calls and
closes/kills only its own helper. A lost mutation reply stays `result_unknown`;
only an observed worker exit proves its old session absent. New discovery may
start a fresh helper, never replay or rebind an old action.

The owned Win32 fixture exercises Unicode text, checkbox, list selection,
button, password/disabled controls, window images, foreign session IDs,
consumed frames, changed control state/parent title, removed targets, and
optional real-clock expiry. Its independent receipt verifies foreground and
pointer preservation. The actual authenticated harness and native plugin route
is covered by the integration test of the local harness,
including managed-browser multi-select, final Save and cancellation. Cloud and
model calls are isolated fixtures; these tests do not establish real-model or
cross-machine acceptance.
