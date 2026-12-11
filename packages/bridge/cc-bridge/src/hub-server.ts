// Real unix-socket I/O for the hub: server side wraps each connected shell into
// a ShellConn for the pure hub core; client side gives a shell a HubTransport.
// Thin glue only — framing/logic live in hub-protocol.ts / hub.ts / shell.ts.
import net from "node:net";
import { randomUUID } from "node:crypto";
import {
  getNetworkExecutionFence,
  isNetworkExecutionCurrent,
} from "./network-execution-fence.js";
import fs from "node:fs";
import { decodeFrames, encodeFrame, type HubFrame } from "./hub-protocol.js";
import type { Hub, ShellConn } from "./hub.js";
import type { HubTransport } from "./shell.js";

/** Windows named pipes (`\\.\pipe\…`) are kernel objects, not filesystem
 * entries — they vanish with their last handle and cannot be unlinked. */
function isPipePath(p: string): boolean {
  return p.startsWith("\\\\.\\pipe\\") || p.startsWith("\\\\?\\pipe\\");
}

function acquireHubLock(socketPath: string): string | null {
  if (isPipePath(socketPath)) return null;
  const lockPath = socketPath + ".lock";
  try {
    fs.writeFileSync(lockPath, String(process.pid), {
      encoding: "utf8",
      flag: "wx",
    });
    return lockPath;
  } catch {
    try {
      const owner = Number(fs.readFileSync(lockPath, "utf8").trim());
      if (Number.isInteger(owner) && owner > 0) {
        try {
          process.kill(owner, 0);
          throw new Error(
            "hub already running for " + socketPath + " (pid " + owner + ")",
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            fs.unlinkSync(lockPath);
            fs.writeFileSync(lockPath, String(process.pid), {
              encoding: "utf8",
              flag: "wx",
            });
            return lockPath;
          }
          throw error;
        }
      }
    } catch (error) {
      if ((error as Error).message.startsWith("hub already running")) {
        throw error;
      }
      try {
        fs.unlinkSync(lockPath);
        fs.writeFileSync(lockPath, String(process.pid), {
          encoding: "utf8",
          flag: "wx",
        });
        return lockPath;
      } catch {
        /* fall through to the actionable error below */
      }
    }
    throw new Error("hub lock already exists for " + socketPath);
  }
}

/** Listen on a unix socket (posix) or named pipe (Windows); each connecting
 * shell becomes a ShellConn fed to the hub. */
export function startHubServer(
  hub: Hub,
  socketPath: string,
  log: (l: string) => void,
  onState?: (state: "listening" | "error" | "closed") => void,
): { close: () => void } {
  const observe = (state: "listening" | "error" | "closed") => { try { onState?.(state); } catch { /* passive observer */ } };
  const lockPath = acquireHubLock(socketPath);
  if (!isPipePath(socketPath)) {
    try {
      fs.unlinkSync(socketPath); // clear a stale socket file
    } catch {
      /* none */
    }
  }
  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    let buf = "";
    let frameCb: (f: HubFrame) => void = () => {};
    let closeCb: () => void = () => {};
    const conn: ShellConn = {
      send: (f) => {
        try {
          sock.write(encodeFrame(f));
        } catch {
          /* socket gone */
        }
      },
      onFrame: (cb) => {
        frameCb = cb;
      },
      onClose: (cb) => {
        closeCb = cb;
      },
    };
    hub.addShell(createNetworkFencedShellConn(conn)); // installs callbacks synchronously
    sock.on("data", (chunk: string) => {
      const res = decodeFrames(buf + chunk);
      buf = res.rest;
      for (const f of res.frames) frameCb(f);
    });
    sock.on("close", () => closeCb());
    sock.on("error", () => {
      /* a broken shell socket must not crash the hub */
    });
  });
  server.on("error", (e) => { observe("error"); log(`hub server error: ${(e as Error).message}`); });
  server.listen(socketPath, () => { observe("listening"); log(`hub listening on ${socketPath}`); });
  server.on("close", () => observe("closed"));
  return {
    close: () => {
      try {
        server.close();
      } catch {
        /* ignore */
      }
      if (!isPipePath(socketPath)) {
        try {
          fs.unlinkSync(socketPath);
        } catch {
          /* ignore */
        }
      }
      if (lockPath) {
        try {
          if (
            Number(fs.readFileSync(lockPath, "utf8").trim()) === process.pid
          ) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          /* ignore */
        }
      }
    },
  };
}

/** Connect a shell to the hub's unix socket as a HubTransport. A failed connect
 * (hub not up yet → ECONNREFUSED) or any socket error surfaces through onClose so
 * the shell can retry; 'close' always follows 'error', but we guard against a
 * double fire so the shell only schedules one reconnect. */
export function realHubConnect(socketPath: string): HubTransport {
  const sock = net.connect(socketPath);
  sock.setEncoding("utf8");
  let closed = false;
  let closeCb: () => void = () => {};
  const fireClose = () => {
    if (closed) return;
    closed = true;
    closeCb();
  };
  sock.on("error", fireClose); // swallow + surface as close (else it throws)
  sock.on("close", fireClose);
  return {
    write: (l) => {
      try {
        sock.write(l);
      } catch {
        /* ignore */
      }
    },
    onData: (cb) => sock.on("data", (c: string) => cb(c)),
    onClose: (cb) => {
      closeCb = cb;
    },
    end: () => {
      try {
        sock.end();
      } catch {
        /* ignore */
      }
    },
  };
}

/** Keep live predicates in the hub process. A shell receives only an opaque,
 * socket-scoped lease and must validate it before EACH delayed PTY write. */
export function createNetworkFencedShellConn(conn: ShellConn): ShellConn {
  const leases = new Map<
    string,
    {
      termId: string;
      frame: HubFrame;
      expiresAt: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const leaseTtlMs = 5 * 60_000;
  const leaseCap = 256;
  let capability = false;
  let registeredTermId: string | undefined;
  let onFrame: (frame: HubFrame) => void = () => {};
  const retire = (token: string) => {
    const lease = leases.get(token);
    if (lease) clearTimeout(lease.timer);
    leases.delete(token);
  };
  return {
    send: (frame) => {
      if (frame.t !== "in" || !getNetworkExecutionFence(frame)) {
        conn.send(frame);
        return;
      }
      const reject = (error: string) =>
        onFrame({
          t: "input_ack",
          termId: frame.termId,
          requestId: frame.requestId ?? "",
          sessionId: frame.sessionId ?? "",
          ok: false,
          error,
        });
      if (!capability || frame.termId !== registeredTermId) {
        reject("network_fence_unsupported");
        return;
      }
      if (!isNetworkExecutionCurrent(frame)) {
        reject("network_fence_stale");
        return;
      }
      if (leases.size >= leaseCap) {
        reject("network_fence_capacity");
        return;
      }
      const token = randomUUID();
      const timer = setTimeout(() => retire(token), leaseTtlMs);
      timer.unref?.();
      leases.set(token, {
        termId: frame.termId,
        frame,
        expiresAt: Date.now() + leaseTtlMs,
        timer,
      });
      conn.send({ ...frame, networkFence: { version: 1, token } });
    },
    onFrame: (cb) => {
      onFrame = cb;
      conn.onFrame((frame) => {
        if (frame.t === "reg") {
          capability = frame.networkFenceVersion === 1;
          registeredTermId = frame.termId;
        } else if (frame.t === "network_fence_check") {
          const lease = leases.get(frame.token);
          const ok =
            !!lease &&
            lease.termId === frame.termId &&
            frame.termId === registeredTermId &&
            Date.now() < lease.expiresAt &&
            isNetworkExecutionCurrent(lease.frame);
          if (!ok) retire(frame.token);
          conn.send({
            t: "network_fence_result",
            termId: frame.termId,
            checkId: frame.checkId,
            ok,
          });
          return;
        } else if (frame.t === "network_fence_release") {
          if (leases.get(frame.token)?.termId === frame.termId)
            retire(frame.token);
          return;
        }
        cb(frame);
      });
    },
    onClose: (cb) =>
      conn.onClose(() => {
        for (const token of leases.keys()) retire(token);
        capability = false;
        cb();
      }),
  };
}
