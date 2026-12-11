import { cliInvocation } from "./cli-paths.js";
// Real node-pty adapter, isolated so the native dep can be mocked elsewhere and
// kept out of non-mirror code paths (imported dynamically by bridge.ts).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { isWinCmdShim } from "./engine-spawn.js";
import type { PtyLike, PtySpawnOpts, SpawnPty } from "./pty-mirror.js";

const require = createRequire(import.meta.url);

/** node-pty package dir, or undefined when unresolvable (optionalDependency —
 * handled at spawn time). Shared by the exec-bit fix and the self-heal. */
function resolveNodePtyDir(): string | undefined {
  try {
    return path.dirname(require.resolve("node-pty/package.json"));
  } catch {
    return undefined;
  }
}

/** node-pty 1.1.0 ships the darwin spawn-helper without the executable bit, so
 * `pty.fork` dies with `posix_spawnp failed`. chmod +x it (idempotent; swallows
 * missing-file / other-platform cases). */
export function ensureExecutable(file: string): void {
  try {
    if (!fs.existsSync(file)) return;
    const mode = fs.statSync(file).mode;
    fs.chmodSync(file, mode | 0o111);
  } catch {
    /* best effort */
  }
}

function fixSpawnHelper(): void {
  const ptyDir = resolveNodePtyDir();
  if (!ptyDir) return; // not resolvable — handled at spawn time
  for (const arch of ["darwin-arm64", "darwin-x64"]) {
    ensureExecutable(path.join(ptyDir, "prebuilds", arch, "spawn-helper"));
  }
}

/** node-pty (ConPTY) cannot spawn `.cmd`/`.bat` shims directly (error 193) —
 * wrap them in a cmd.exe /c hop. Real .exe / bare names pass straight through.
 * Pure; exported for tests. */
export function ptySpawnTarget(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } {
  if (platform === "win32" && isWinCmdShim(command)) {
    return { file: "cmd.exe", args: ["/c", command, ...args] };
  }
  return { file: command, args };
}

/** The slice of node-pty this adapter uses. Declared locally because the
 * package is optional: a skipped native install must not break type checks. */
type NodePtyModule = {
  spawn(
    file: string,
    args: string[],
    options: { name: string; cols: number; rows: number; cwd?: string; env: { [key: string]: string } },
  ): {
    pid: number;
    onData(cb: (data: string) => void): void;
    onExit(cb: () => void): void;
    write(data: string): void;
    resize(cols: number, rows: number): void;
    kill(): void;
  };
};

export function realSpawnPty(o: PtySpawnOpts): PtyLike {
  fixSpawnHelper();
  // node-pty is an optionalDependency: a failed native install (missing build
  // tools / ABI mismatch) must not take the whole bridge down — only terminal
  // mode. App-server / headless control paths never touch this module.
  let nodePty: NodePtyModule;
  try {
    nodePty = require("node-pty") as NodePtyModule;
  } catch (e) {
    throw new Error(
      `node-pty is not installed on this machine (terminal mode disabled; app-server control still works): ${(e as Error).message}`,
    );
  }
  const invocation = cliInvocation(o.command, o.args, { env: o.env });
  const p = nodePty.spawn(invocation.command, invocation.args, {
    name: "xterm-256color",
    cols: o.cols,
    rows: o.rows,
    cwd: o.cwd,
    env: (invocation.env ?? o.env ?? process.env) as { [key: string]: string },
  });
  return {
    pid: p.pid,
    onData: (cb) => {
      p.onData(cb);
    },
    onExit: (cb) => {
      p.onExit(() => cb());
    },
    write: (d) => p.write(d),
    resize: (c, r) => p.resize(c, r),
    kill: () => p.kill(),
  };
}

/** Absolute paths of the node-pty darwin prebuild binaries ([spawn-helper,
 * pty.node]). Empty on other platforms / when node-pty is unresolvable. */
function ptyPrebuildPaths(): string[] {
  if (process.platform !== "darwin") return [];
  const ptyDir = resolveNodePtyDir();
  if (!ptyDir) return [];
  const arch = process.arch === "arm64" ? "darwin-arm64" : "darwin-x64";
  return [
    path.join(ptyDir, "prebuilds", arch, "spawn-helper"),
    path.join(ptyDir, "prebuilds", arch, "pty.node"),
  ];
}

/** Self-heal for "terminal claude exits instantly, zero output": macOS
 * (syspolicyd/Gatekeeper) intermittently SIGKILLs node-pty's
 * spawn-helper at exec time and CACHES the kill verdict per-inode — the file
 * then dies on every exec forever, while its bytes/xattrs stay identical to a
 * healthy copy (undetectable by diff). The cure is a FRESH INODE: rewrite the
 * same bytes to a temp file (fs.writeFile also drops the com.apple.provenance
 * xattr a cp/npm install carries) and atomically rename it over the old path.
 * Already-running processes keep the old inode; the next posix_spawn picks up
 * the new one. Returns true if at least one binary was refreshed. */
export function refreshPtyPrebuildInodes(): boolean {
  let ok = false;
  for (const f of ptyPrebuildPaths()) {
    try {
      const bytes = fs.readFileSync(f);
      const tmp = `${f}.heal-${process.pid}`;
      fs.writeFileSync(tmp, bytes);
      ensureExecutable(tmp);
      fs.renameSync(tmp, f);
      ok = true;
    } catch {
      /* per-file best effort */
    }
  }
  return ok;
}

/** A pty that dies within this window having produced ZERO bytes was killed
 * before it could run (the SIGKILL fingerprint) — a legit `claude` exit always
 * prints something (TUI frame, version string, CLI error), even on failure. */
const FAST_EMPTY_EXIT_MS = 2000;

/** Wrap a spawnPty with self-healing: on a fast-empty exit (or a synchronous
 * spawn throw, e.g. `posix_spawnp failed`), refresh the prebuild inodes and
 * respawn ONCE, presenting one continuous PtyLike to the caller (mirror/shell
 * never notice). Full functionality is preserved — the phone keeps control of
 * the retried pty; this is NOT a degraded fallback. If the retry also dies,
 * a clear warning is emitted on the data channel before the exit is forwarded,
 * so the failure is never silent. `kill()` (user quit) suppresses healing —
 * that exit is intentional. */
export function makeSelfHealingSpawnPty(
  spawn: SpawnPty,
  heal: () => boolean,
): SpawnPty {
  return (o) => {
    const dataCbs: ((d: string) => void)[] = [];
    const exitCbs: (() => void)[] = [];
    let inner: PtyLike | undefined;
    let healed = false;
    let killedByUs = false;
    let exitDelivered = false;

    const emit = (d: string) => {
      for (const cb of dataCbs) cb(d);
    };
    const deliverExit = (warn?: string) => {
      if (exitDelivered) return;
      exitDelivered = true;
      if (warn) emit(warn);
      for (const cb of exitCbs) cb();
    };
    const paint = (msg: string) => `\r\n\x1b[33m[Nexting] ${msg}\x1b[0m\r\n`;

    const wire = () => {
      const p = inner!;
      const born = Date.now();
      let gotData = false;
      p.onData((d) => {
        gotData = true;
        emit(d);
      });
      p.onExit(() => {
        const fastEmpty = Date.now() - born < FAST_EMPTY_EXIT_MS && !gotData;
        if (!killedByUs && fastEmpty && !healed && heal()) {
          healed = true;
          emit(
            paint(
              "macOS killed the pty helper — self-healed (fresh inode), restarting session… macOS 秒杀了终端组件,已自愈,正在重启会话",
            ),
          );
          spawnOnce();
          return;
        }
        deliverExit(
          !killedByUs && fastEmpty
            ? paint(
                healed
                  ? "pty helper still dies after self-heal — run `npm i -g nexting-cc-bridge` to reinstall. 自愈未成功,请重装桥。"
                  : "pty exited immediately with no output. 终端子进程启动即退出。",
              )
            : undefined,
        );
      });
    };
    const spawnOnce = () => {
      try {
        inner = spawn(o);
        wire();
      } catch (e) {
        if (!healed && heal()) {
          healed = true;
          spawnOnce();
          return;
        }
        // Surface a synchronous spawn failure the same never-silent way.
        queueMicrotask(() =>
          deliverExit(paint(`pty spawn failed: ${(e as Error).message}`)),
        );
      }
    };
    spawnOnce();
    return {
      // Ownership must refer to the actual child, including a healed retry.
      get pid() { return inner?.pid; },
      onData: (cb) => {
        dataCbs.push(cb);
      },
      onExit: (cb) => {
        exitCbs.push(cb);
      },
      write: (d) => {
        try {
          inner?.write(d);
        } catch {
          /* pty already gone — exit path owns reporting */
        }
      },
      resize: (c, r) => {
        try {
          inner?.resize(c, r);
        } catch {
          /* same */
        }
      },
      kill: () => {
        killedByUs = true;
        try {
          inner?.kill();
        } catch {
          /* same */
        }
      },
    };
  };
}

/** Fence managed input to the process captured at launch. A self-healed child
 * must not receive the old process's authorized input before discovery polls. */
export function capturePtyProcessFence(handle: Pick<PtyLike, "pid">): () => boolean {
  const initialPid = handle.pid;
  return () => Number.isSafeInteger(initialPid) && initialPid! > 0 && handle.pid === initialPid;
}

/** The production spawn used by every pty call site (terminal `term` command,
 * `mirror`, and phone-driven PTY sessions): real node-pty + the self-heal
 * wrapper. Drop-in replacement for realSpawnPty. */
export const realSpawnPtySelfHealing: SpawnPty = makeSelfHealingSpawnPty(
  realSpawnPty,
  refreshPtyPrebuildInodes,
);
