# User-level terminal manager

This package owns PTYs, bounded in-memory terminal state and trusted session policy independently of a screen or RTC connection. It uses `@nexting/remote-terminal` for the exact shared wire, pinned xterm factory, framing, snapshot and policy reducer. No shell commands, output, title, cwd, drafts or passwords are logged or persisted by this package.

Local verification:

```sh
npm ci
node scripts/prepare-pty.mjs
npm run build:native # macOS or Linux
npm run typecheck
npm test
npm run build
npm run test:mac     # synthetic private HOME; no daily shell profiles
```

No install, launchd registration, signing, distribution or version allocation is performed. Release packaging must ship the exact native and shared resources from its signed manifest. Darwin helper executable preparation affects only the verified pinned package asset.

The exported `TerminalSessionManager` is given trusted native OS observations and verified Cloud policy receipts. Its `connect` context MUST be derived from Cloud terminal-ticket consumption bound to the actual DTLS peer. A wire identity is not authentication. The supervisor socket's UID/SID and boot nonce prove the local bridge, not the remote controller. Do not expose supervisor requests to a renderer.

`applyPolicyReceipt` handles pending scoped stops before content; `stopIntentReceipts` returns authoritative results for Cloud ACK. Prior epoch/null epoch without known process evidence stays unknown. Reconnect never automatically creates or replays input. Explicit stop is separate from detach. Lock state starts unknown, stale access freezes I/O without killing tasks, and native verification never enters the Node password path. Current native connection loss sets unknown immediately.

The CLI consumes bootstrap JSON on inherited fd3 and offers bounded length-prefixed private IPC. See `src/supervisor.ts` for exact requests. Policy and OS messages carry `sourceAgeMs`, not timestamps from another process; freshness is counted in the manager's monotonic clock. Raw native-password packets must be intercepted by native DTLS code before forwarding to this endpoint.

macOS supports the current user's configured `/bin/zsh` or `/bin/bash` login shell with no fallback. Elevated hosts are rejected. Its pre-exec supervisor keeps the initially registered SID identity alive across exec and rapid shell exit. Stop signals only verified audit tokens and retains that anchor until other members are gone. Native calls have hard per-call deadlines within the total stop budget. Before the SID anchor is signaled, a private unpredictable marker is written through the same PTY stream and removed before parsing. The shell exit callback waits for that stream barrier; an unavailable barrier remains unknown within the same 5-second stop budget. No fixed sleep or node-pty forced-close timer counts as complete final output. Observed stable-empty receipts do not promise malicious-fork or escaped-service containment.

Linux uses the same enrollment and drain barriers with the configured system login shell (bash, zsh, sh, dash or fish). Linux reads peer credentials from the accepted private Unix socket. The stop helper verifies the session, owner and start time through the same proc directory descriptor used for kernel signaling. It requires a working procfs and pidfd signaling, and makes each PTY anchor a subreaper so exited descendants can be reaped before a stop receipt. The backend runs as the unprivileged desktop user.

On Linux, use Node 22.18 or newer with a C/C++ compiler, make, Python, pkg-config, and the libsystemd and Linux-PAM development packages. Install this package with its npm lifecycle scripts enabled so the lockfile's node-pty addon is compiled for the machine. Build `shared/remote-terminal` and then run `npm run build:native`, `npm run build` and `npm run test:linux` from this directory. The integration suite validates private IPC, native PTY behavior and cleanup without a Nexting login. Linux desktop admission and controller transport have independent readiness requirements.

The Linux `terminal-observer` helper reads the unique active local X11/Wayland session for its Unix user from system logind and binds observation to the session start time. It emits read-only `osObservation` samples with a monotonic timestamp, and exits when its owner closes stdin. Unreadable or ambiguous lock state is reported as unknown. Run `npm run test:linux:logind` as the user of an active graphical session to test the native source without an account.

The Linux native peer can spawn its manifest-covered `terminal-host/native/linux/bin/terminal-password` for a single account check. Give the child one endpoint of a private, unnamed `AF_UNIX` stream socketpair as stdin and `--parent-pid <pid>` as arguments. The peer keeps the other endpoint, writes 1–512 non-NUL password bytes and shuts down its write side. Use no password in arguments, environment or logs. The verifier checks the kernel socket peer and real user, checks the system PAM `login` authentication and account stack without opening a PAM session, and exits with 0 for verified, 1 for rejected or 2 for unavailable. Treat other termination as unavailable. The caller still owns the authenticated transport, challenge consumption, and fresh session and lock-epoch checks before and after verification. Run `npm run test:linux:password` as a non-root user to check the inherited-socket boundary and malformed requests without using an account password.

Windows uses a separate native Job/ConPTY adapter. Manager restart starts a new epoch. Crash process-ledger recovery, signed/minimum-OS qualification, real password/lock and physical device/network E2E require their own evidence. Unknown receipts must remain pending.
