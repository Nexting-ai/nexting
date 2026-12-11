# Nexting Agent Control computer bridge

Part of the Nexting Agent Control source preview, under the MIT License (see the
repository [LICENSE](../../../LICENSE) and [NOTICE](../../../NOTICE.md)). It runs
independently of the Nexting app's own bridge; do not install it over that bridge.

Use Node.js 22.13 or later within a supported major release (22 or 24+).
From the repository root, `npm run deps` installs the locked dependencies of
all five packages (`packages/bridge/cc-bridge`, `packages/bridge/desktop-bridge`, `relay`, `web`
and `push`); then run `npm run build` and `npm test`.
No build command installs a daemon or replaces an official application.

The standalone entrypoint is `packages/bridge/cc-bridge/dist/selfhost-cli.js`. Use its
help before running it. Official Cloud accounts and official bridge configuration
are not a substitute for standalone pairing.

`EXPORT.json` lists the released file paths and content hashes. Real terminal
captures, official installers and private history are not included.
Every supported Agent runs from the user's own installation and credentials;
this software does not redistribute the Agents themselves.

The service and Web packages retain their own documentation and test entrypoints.
The standalone CLI and `packages/bridge/desktop-bridge/dist/selfhost-cli.js` guardian run
in the foreground. The guardian owns only the child bridge processes it starts;
its process-running status does not claim encrypted business readiness. This
candidate does not install a background service or replace the official supervisor.

This candidate requires a fresh independent service/bridge identity and profile
when upgrading from v5 or earlier pilot artifacts. Their catalogs do not contain
the required durable key-revision floors; startup refuses to invent missing
records. Keep old pilot state for its matching artifact or restore a complete
matching backup. Do not delete individual keys or reuse a prior pilot identity
to bypass this check.

On macOS, the independent bridge uses a small Keychain storage root and hash
journal with an encrypted file-backed session catalog. Its sealed identity and
per-peer sequence anchor remain in Keychain. Missing or mismatched trusted state
fails closed. Earlier unsealed candidate profiles are not silently migrated;
use a new independent service/bridge pairing and profile, or restore the complete
matching trusted state. A new browser grant alone cannot repair missing bridge
storage. See `docs/reference/architecture-and-security.md` for recovery boundaries
and the limits of synthetic storage tests.
