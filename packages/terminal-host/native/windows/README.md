# Windows terminal backend

This helper is a user-session component of `packages/terminal-host`, not a service,
terminal selector or user-facing CLI. It requires Windows 10 ConPTY and a
non-elevated interactive account. The signed packaging owner ships
`bin/terminal-conpty.exe` next to the compiled manager.

Build it with `build.ps1 -VcVars <path to vcvars64.bat>`. The script needs one
public header, which it checks against a pinned SHA-256: save `json.hpp` from the
[nlohmann/json](https://github.com/nlohmann/json) 3.11.3 release (MIT) as
`.deps/json.hpp` in this folder or pass `-JsonHeader`.

`adapter.ts` spawns one helper per owned Job. A private inherited pipe supplies
random named-pipe path, nonce and expected parent PID. Native creates a protected
current-SID DACL with FIRST_PIPE_INSTANCE and remote-client denial, verifies the
actual named-pipe peer PID/token SID/session and the boot nonce, then returns a
suspended OS-shipped PowerShell inside a no-breakaway Job. `activate` runs only
after manager registry enrollment. There is no remote shell path/env/command
option and no fallback. Shell metadata includes the executable file version.

Binary protocol: u32BE body length, u8 operation, u32BE request ID, payload.
Operations: 1 activate; 2 bytes (1..65536); 3 cols/rows (two u16BE); 4 pause;
5 resume; 6 stop budgetMs(u32BE, max5000); 7 output credit(u32BE).
Replies: 0x80 id0 initial bounded JSON(pid/shell/sid); 0x80 requestID one-byte
success; 0x81 id0 raw output; 0x82 id0 signed i32 exit code. Input ACK follows
WriteFile completion. Native output starts with64KiB credit; JS returns credit
only as callbacks consume data. Pausing does not pause stop/input ACKs. Root
exit closes/drains ConPTY before exit notification; it never proves Job emptiness.
Only TerminateJobObject plus QueryInformationJobObject ActiveProcesses==0 confirms
stop. Unknown/timeouts remain unknown. RTC detach never reaches this protocol.

`ipc.ts` uses the same helper's separate broker mode to expose the manager's
bounded supervisor JSON protocol. The native broker checks the accepted pipe SID
and OS session; Node additionally verifies the secret nonce. A supervisor
connection loss recreates only the pipe broker and detaches peers. It does not
restart the manager or Jobs. The manager's parent owns explicit confirmed shutdown.

Portable checks: `tsx --test native/windows/adapter.test.ts`, strict tsc, and
`bootstrap.test.cpp`, which any C++17 compiler builds with `.deps` on its include path.
Windows-only verification (never inferred from portable checks): build helper,
then explicitly opt in with `NEXTING_TERMINAL_WINDOWS_TEST=1` and run
`tsx --test native/windows/conpty.integration.ts` in an authorized test account.
This launches real PowerShell under that account; profiles and OS shell history
are normal OS behavior. The default test is skipped on Mac and without opt-in.
