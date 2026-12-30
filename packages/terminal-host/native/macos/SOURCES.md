# Native source provenance

`proc-session.c` is Nexting code. The API review used Apple XNU `f6217f891ac0bb64f3d375211650a4c1ff8ca1ea` evidence for public SDK calls: task_name_for_pid → TASK_AUDIT_TOKEN → proc_signal_with_audittoken. No private PID flavor/ABI or fabricated audit token is used for signaling. Apple implementation code is not vendored. Token arrays are opaque bytes obtained from the kernel; getters validate PID/UID before a signal.

Product changes add same-normal-user rejection, accepted Unix-socket getpeereid, complete-scan reporting, asynchronous bounded invocation in TypeScript, and `launch-barrier.c` (new Nexting source). The launcher waits for private approval before forking/execing the configured login shell, retaining the enrolled SID leader until all other observed owned members are gone. Stop is per audited identity, never group/UID-wide kill. It reports observed stable emptiness, not containment of hostile forks or escaped services.

Current SDK/runtime compiled and tested on local macOS arm64 only. Minimum OS symbol availability, signed/hardened runtime and x64 still require release qualification. If identity or public API is unavailable, startup/stop fails closed. OS passwords are outside these helpers.

node-pty is pinned to 1.1.0 (MIT, package LICENSE); xterm 6.0.0 is consumed through the shared controlled package (MIT, shared package notices). No GPL terminal client code is copied.
