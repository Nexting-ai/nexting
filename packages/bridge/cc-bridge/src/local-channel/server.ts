import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { channelProof, proofMatches } from "./proof.js";

export type LocalCommandResult = { ok: true; data?: Record<string, unknown> } | { ok: false; error: string };
export type LocalChannelOptions = {
  dir: string;
  /** 64-hex App-owned secret; enables the v2 mutual-HMAC handshake (no file token). */
  secret?: string;
  engine: "cc" | "codex";
  onCommand: (msg: Record<string, unknown>) => Promise<LocalCommandResult> | LocalCommandResult;
  log?: (line: string) => void;
};
export type LocalChannel = {
  publish: (frame: unknown) => void;
  hasSubscribers: () => boolean;
  close: () => Promise<void>;
};

const MAX_SOCKETS = 16;
const MAX_BUFFER = 4 * 1024 * 1024;
const MAX_QUEUED = 32;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : error instanceof Error ? error.message : "unknown";
}

/**
 * Authenticated unix-socket control server for one engine bridge. Security
 * model mirrors codex-app-link: private 0700 directory, 0600 socket and
 * descriptor, bounded sockets/buffers/queues. Auth is either a v1 random
 * token (in the descriptor) or, with `secret`, v2 mutual App-secret HMAC
 * with no token in the descriptor. Setup failure
 * returns null and never throws; the bridge keeps working without the channel.
 */
export async function startLocalChannel(opts: LocalChannelOptions): Promise<LocalChannel | null> {
  const log = opts.log ?? (() => {});
  const descriptor = path.join(opts.dir, "owner.json");
  const socketPath = path.join(opts.dir, `c-${process.pid}-${randomBytes(3).toString("hex")}.sock`);
  const v2 = opts.secret !== undefined;
  if (v2 && !/^[0-9a-f]{64}$/.test(opts.secret ?? "")) {
    log("local channel unavailable: invalid_secret");
    return null;
  }
  const secret = opts.secret ?? "";
  const token = v2 ? "" : randomBytes(32).toString("hex");
  const sockets = new Set<net.Socket>();
  const subscribers = new Set<net.Socket>();

  const server = net.createServer(socket => {
    if (sockets.size >= MAX_SOCKETS) { socket.destroy(); return; }
    sockets.add(socket);
    let authenticated = false;
    const serverNonce = randomBytes(32).toString("hex");
    let closed = false;
    let buffered = "";
    let queued = 0;
    let queue = Promise.resolve();
    const send = (message: unknown) => {
      if (closed) return;
      if (socket.writableLength > MAX_BUFFER) { socket.destroy(); return; }
      socket.write(JSON.stringify(message) + "\n");
    };
    const handle = async (message: Record<string, unknown>) => {
      if (closed) return;
      if (!authenticated && v2) {
        const clientNonce = message.clientNonce;
        const proof = message.proof;
        if (message.t !== "hello" || message.protocol !== 2 ||
            typeof clientNonce !== "string" || !/^[0-9a-f]{64}$/.test(clientNonce) ||
            typeof proof !== "string" ||
            !proofMatches(proof, channelProof(secret, "client", opts.engine, serverNonce, clientNonce))) {
          socket.destroy(); return;
        }
        authenticated = true;
        send({ t: "ready", protocol: 2, engine: opts.engine, proof: channelProof(secret, "server", opts.engine, serverNonce, clientNonce) });
        return;
      }
      if (!authenticated) {
        const supplied = message.token;
        if (message.t !== "hello" || typeof supplied !== "string" ||
            supplied.length !== token.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) {
          socket.destroy(); return;
        }
        authenticated = true;
        send({ t: "ready", protocol: 1, engine: opts.engine });
        return;
      }
      if (message.t === "sub") { subscribers.add(socket); return; }
      if (message.t === "cmd" && typeof message.id === "string") {
        const inner = asRecord(message.msg);
        if (!inner) { send({ t: "ack", id: message.id, ok: false, error: "invalid_msg" }); return; }
        let result: LocalCommandResult;
        try { result = await opts.onCommand(inner); }
        catch (error) { result = { ok: false, error: error instanceof Error ? error.message : "command_failed" }; }
        send(result.ok ? { t: "ack", id: message.id, ok: true, data: result.data } : { t: "ack", id: message.id, ok: false, error: result.error });
        return;
      }
      socket.destroy();
    };
    socket.setEncoding("utf8");
    if (v2) send({ t: "challenge", protocol: 2, engine: opts.engine, nonce: serverNonce });
    socket.on("data", chunk => {
      buffered += chunk;
      if (Buffer.byteLength(buffered) > MAX_BUFFER) { socket.destroy(); return; }
      let newline;
      while ((newline = buffered.indexOf("\n")) !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        let message: Record<string, unknown> | null = null;
        try { message = asRecord(JSON.parse(line)); } catch { message = null; }
        if (!message || ++queued > MAX_QUEUED) { socket.destroy(); return; }
        const parsed = message;
        queue = queue.then(async () => {
          try { await handle(parsed); } finally { queued--; }
        }).catch(() => { socket.destroy(); });
      }
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => { closed = true; sockets.delete(socket); subscribers.delete(socket); });
  });
  server.on("error", () => { /* endpoint unavailable; bridge remains usable */ });

  let published = false;
  const cleanup = () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) server.close();
    if (published) {
      try {
        const current = asRecord(JSON.parse(fs.readFileSync(descriptor, "utf8")));
        if (current?.pid === process.pid) fs.unlinkSync(descriptor);
      } catch { /* a newer owner or cleanup already removed the descriptor */ }
    }
    try { fs.unlinkSync(socketPath); } catch { /* no endpoint */ }
  };

  try {
    fs.mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(opts.dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error("unsafe_directory");
    // Never replace a different live owner; ambiguous descriptors are failures.
    let stale = false;
    if (fs.existsSync(descriptor)) {
      const old = asRecord(JSON.parse(fs.readFileSync(descriptor, "utf8")));
      if (typeof old?.pid !== "number") throw new Error("invalid_owner");
      try { process.kill(old.pid, 0); throw new Error("owner_alive"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      stale = true;
      if (typeof old.socketPath === "string") {
        const dirRoot = path.resolve(opts.dir) + path.sep;
        const oldSocket = path.resolve(old.socketPath);
        if (oldSocket.startsWith(dirRoot)) { try { fs.unlinkSync(oldSocket); } catch { /* already gone */ } }
      }
    }
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, () => { server.off("error", reject); resolve(); }); });
    fs.chmodSync(socketPath, 0o600);
    if (stale) fs.unlinkSync(descriptor);
    fs.writeFileSync(descriptor, JSON.stringify(v2 ? { protocol: 2, engine: opts.engine, socketPath, pid: process.pid } : { protocol: 1, engine: opts.engine, socketPath, token, pid: process.pid }), { flag: "wx", mode: 0o600 });
    published = true;
  } catch (error) {
    log(`local channel unavailable: ${errorCode(error)}`);
    cleanup();
    return null;
  }

  let done = false;
  return {
    publish(frame) {
      if (subscribers.size === 0) return;
      let line: string;
      try { line = JSON.stringify({ t: "frame", frame }) + "\n"; }
      catch (error) { log(`local channel frame dropped: ${errorCode(error)}`); return; }
      for (const socket of subscribers) {
        try {
          if (socket.writableLength > MAX_BUFFER) socket.destroy();
          else socket.write(line);
        } catch (error) { log(`local channel write failed: ${errorCode(error)}`); socket.destroy(); }
      }
    },
    hasSubscribers: () => subscribers.size > 0,
    async close() {
      if (done) return;
      done = true;
      const closing = server.listening ? new Promise<void>(resolve => server.close(() => resolve())) : Promise.resolve();
      cleanup();
      await closing;
    },
  };
}
