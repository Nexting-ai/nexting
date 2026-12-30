# `@nexting/managed-pty`

Cross-platform core for Nexting's **Managed PTY & Multi-Device TUI Sync (`managed-pty/v1`)** foundation.

## Exports
- `.` (`dist/index.js`): Protocol codecs, `pty_sync_*` Cloud wire types, `OSC 7501`/`0`/`2` observer, terminal query stripper, DEC Mode 2026 output coalescer, submit-safe writer, SGR mouse guard, and `ManagedPtyClientSession`.
- `./host` (`dist/host.js`): `@xterm/headless 6.0.0` public-API `HeadlessVtHost` (universal ANSI Paint serializer + host query responder) and `ManagedPtyManager` (multi-client `observe`/`control` Resize Lease, credit pacing, slow-consumer `resync_paint`, `lastOffset` fast-resume).
- `./client` (`dist/client.js`): Browser/renderer/lightweight-client safe subset (zero `@xterm/headless` dependency).

## Verification
```sh
npm run typecheck
npm run build
npm test
```
