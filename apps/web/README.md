# Agent Control Web

Browser client for Nexting Agent Control, MIT License (see the repository
[LICENSE](../../LICENSE)). It covers every supported Agent (Claude Code, Codex,
Cursor, Grok Build and the ACP Agents) on a responsive browser surface. It is served by the standalone service; it has no official account,
telemetry, updater, phone-device proxy or remote-screen-control integration.

Run `npm ci`, `npm run typecheck`, `npm run build` and `npm test`. Tests need a
Chromium installation: use `npx playwright install chromium` on a test machine,
or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to an existing compatible browser.
Tests create a clean browser profile, temporary service state and synthetic
native bridge peers. They do not use a person's browser profile or model login.

Serve `dist` with the [service](../../packages/relay/README.md), then open its HTTPS URL
(HTTP is permitted only on loopback). Import the separately generated browser
bundle using **Open pairing file**. The browser retains only that Web grant;
owner administration and bridge credentials are not retained. One grant may
include only a subset of the engines. One grant has one active tab per
engine, enforced by a browser lock; another tab can use another engine. Use a
separately paired browser grant for another browser/device. This preserves the
native per-device ordering and avoids competing tabs racing the replay gate.

Choose an engine and conversation, or create one with a working directory and
first message. History comes from the computer. The send state distinguishes
an outstanding send, native agent receipt, completed operation, refusal and an
unknown result. A relay receipt alone never completes an operation. After an
uncertain disconnect, refresh the conversation before deciding to send again.
The client never retries a mutation automatically.

Drafts, attachments and the last displayed conversation remain in memory when
switching conversations/engines or reconnecting. Reloading the page discards
those unsent drafts. Only the pairing grant, wrapped X25519 device private key and its nonextractable local AES wrapping key,
bridge identity pin and sequence counters are persisted in IndexedDB. Disconnect
removes the active pairing and clears in-memory content; revoke the browser grant
on the service to invalidate its credential on every copy of that browser.

Images up to 5 MiB can be attached. Bytes are encrypted before upload. Supported
history images are decrypted on demand from same-origin capability URLs, then
displayed through short-lived blob URLs. Expired, unsupported or undecryptable
attachments fail explicitly. Text and terminal output are inserted as text;
HTML, Markdown scripts and terminal clipboard/OSC commands are never executed.
The terminal surface is a bounded text view, not a full terminal emulator.

Claude terminal input waits for the computer's terminal acknowledgement; Stop
sends Ctrl-C without killing the terminal. Cursor's native capability evidence
determines whether a control request can be answered; requests from its desktop
history surface must still be answered on the computer when that runtime does
not support responses. Approvals keep their original IDs and offered choices.
Reconnecting clears approval cards until the native runtime sends them again.
If it does not replay a pending request, answer it on the computer; a saved card
is not sufficient evidence that an old approval is still actionable.

The service, Web origin and key directory are trusted. Content uses the native
AES-GCM/X25519/HKDF protocol and bridge identity pinning; this does not protect
against a malicious operator replacing the Web JavaScript or initial key
directory. Grok self-hosted business messages use the native authenticated
whole-message wrapper; media uses its session key. Encryption downgrade, wrong
identity, stale epochs and replays are refused.

The browser client has no push notifications, offline writes or background
bridge installer. The iPhone app is in `apps/ios/` (see the
[mobile guide](../../docs/getting-started/connect-phone.md)). The remaining live-engine and
physical-phone gates are listed in the
[preview scope](../../docs/reference/compatibility.md).
