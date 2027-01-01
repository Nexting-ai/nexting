# Remote terminal core

This package provides the shared controller, viewer and session protocol.

```sh
npm ci
npm run fixtures
npm run typecheck
npm test
npm run build
```

No global tools, external fixtures or machine-specific paths are required. Tests
write only `.cache/test-reports/`. Browser builds write `dist/browser/`; generated
native app resources are deliberately not copied by this package. Consumers use
this package's exact lockfile/runtime, not a separately resolved xterm instance.

Exports: `.` (browser-safe codecs/restoration), `./host` (controlled headless
runtime), `./viewer` (controlled browser runtime), `./trusted-policy` (trusted
internal reducer; not a decoder or authentication service). Source is TypeScript;
consumers transpile/bundle it. The build emits a standalone offline browser IIFE.

Private adapters are byte-identical to the independently checked P0 artifacts:

| Artifact | SHA256 |
| --- | --- |
| private/snapshot.cjs | 6a3797b80ef76252de01151674dc46c37294f5a705c7842fcd1b67f9bb91dff7 |
| private/framer.cjs | 89e146f11bd4dbceae993ee50a9bc7caa954b28d651c4a1178e21544ba4efca8 |
| src/trusted-policy.ts | b738519e0452930beeba1415b1d324e742841df2fbd49ca9b16e6ce410bc7433 |

No semantic private-ABI edits are part of promotion. Any xterm upgrade or adapter
change requires renewed continuation, resize, palette/link, parser split and
browser presentation verification. The copied continuity/policy suites retain
assertions; provenance records their original hashes and harness-only changes.
Native bindings, actual OS password/lock correctness, WebView IME, desktop DOM
input, network delivery and signed packaging remain integration/E2E gates.


The offline page exposes `window.NextingTerminalPage` to an authenticated native
container. `start({context, hostName, locale?})` and `disconnect({reason?, locale?})`
accept the [shared locales](../i18n/config.json) and regional aliases such as
`zh-CN` for Simplified Chinese and `zh-TW` for Traditional Chinese.
`disconnect` also renders retry states before admission.
`setLocale(locale)` updates the page while it is open. The page starts with the
browser language and uses English for unsupported tags. Native callers retain
responsibility for admission, frame direction/limits, navigation restrictions,
and independently validating secure-UI challenges. No password or ticket enters
the page. Copy and HTTP(S) link opening require explicit user actions.

Same-account/host reconnect preserves pending native stop IDs and per-session
unsent drafts. `clear()` releases them at account/page end. Creation retries keep
the original operation ID only within the same manager epoch; a manager restart
never automatically creates a new shell. Renderer publication follows the
controller's final generation check; input is never replayed after disconnect.

There is no configured lint script in this package. Typecheck, the behavioral
suites, continuity vectors, resource build and hash checks are separate gates.


Terminal exit is bound to the final normalized output-stream offset. The required
`exited.nextOffset` is an exact uint64 decimal string, on the control channel.
The controller gates input and resize immediately on exit receipt, but lets the
independently ordered output channel complete through that boundary. It retains
the final read-only picture only after snapshot restoration and all output parse
callbacks/ACK sends reach exactly `nextOffset`. A parser ACK is not proof of a
browser paint; visual tests wait for the rendered terminal contents separately.

The pending final tail is bounded by the existing 1 MiB backlog limit and a
5-second deadline from the first exit receipt; duplicate exits do not renew it.
A gap, backwards/over-budget/inconsistent boundary, failed ACK or timeout is
`final_output_unconfirmed`, never a complete-output claim. A host can also emit
`error(final_output_unconfirmed)` before `exited` when its backend knows the tail
is incomplete. Later ready/exit/stop receipts cannot erase that outcome. Page or
account disposal fences outstanding restoration and cancels the deadline. This
unreleased wire change requires synchronized native/manager schema consumers.
