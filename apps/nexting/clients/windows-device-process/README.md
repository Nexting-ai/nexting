# Windows owned process supervisor

Build with `./build.ps1 -VcVars <installed-MSVC-vcvars64.bat>`. C++17, /W4 /WX;
no toolchain is downloaded by this project. The executable is private to the
desktop sidecar (`binaries/nexting-device-process.exe`).

Legacy Harness mode remains `helper.exe <completion-file>`: UTF16LE startup
frame (field count, then character count + bytes for executable/cwd/args), NUL
child stdin, parent stdin as lifetime signal, existing spawnError/exitCode receipt.

ACP opts into `--stdio-v1 <receipt.json> <parent-pid> <stop> <64-hex-nonce>`.
Receipt and stop are fixed sibling names in a fresh canonical local directory.
The helper rejects a reparse directory or existing receipt, pins the directory
without delete sharing, and sets a protected current-user-only inheritable DACL.
Other processes under that same OS user are within the local trust boundary.
The startup frame is unchanged; remaining stdin bytes are ACP input. Only target
stdin/stdout/stderr are inherited. The Job, pinned parent HANDLE, control directory
and upstream stdin are excluded from the handle allowlist.

Before any target executes, parent creation time must precede helper creation,
the parent must still be alive, and the suspended target must join the private
KILL_ON_JOB_CLOSE Job. The parent HANDLE remains pinned; no later PID lookup or
global kill occurs. The main thread watches parent death, target exit, forwarding
thread EOF and the stop file, independent of blocked stdin/stdout/stderr. Explicit
stop does not rely on stdin.end draining. Startup is bounded to 5s; IO cancellation
and thread join to 500ms; EOF grace to 500ms; Job-empty proof to 2500ms. Missing
proof or failed join yields no positive receipt. Process exit closes the Job even
on such failures; closing a Job alone is not a confirmed cleanup receipt.

Successful new receipts require version1, exact nonce, activeProcesses0,
spawnError and exitCode. Receipt creation is exclusive. The Bridge additionally
requires normal helper exit and a bounded regular-file receipt; missing/old helper
or missing/stale receipt never falls back to direct-child termination.

After building cc-bridge, authorized Windows native regression command:
`node --test test/native.test.mjs` (from this folder).
It covers Unicode cwd/argv, invalid-parent refusal, EOF, leader exit, explicit
stop under input backpressure, parent death under input backpressure, and the
original Harness ABI. On non-Windows these are
SKIPPED, not native proof. The separate cc-bridge adapter fixture suite checks wire
serialization, service packaging discovery and fail-closed receipt handling.

The Job covers ordinary CreateProcess descendants. Processes launched by outside
services (for example WMI), administrator intervention and OS failure are not an
application sandbox guarantee. Windows build, Job/ACL behavior and installed-App
verification require actual Windows evidence; a JavaScript fixture is insufficient.
