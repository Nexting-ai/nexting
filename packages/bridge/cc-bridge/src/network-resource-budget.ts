import { bridgeStateDir } from "./bridge-profile.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";

export const NETWORK_RESOURCE_LIMITS = {
  controlSocket: 6, dataSocket: 12, controlDial: 4, dataDial: 4,
  controlHttp: 2, dataHttp: 4, scan: 1,
} as const;
export type NetworkResourceKind = keyof typeof NETWORK_RESOURCE_LIMITS;
export type ResourceReleaseReason = "completed" | "canceled" | "deadline" | "error" | "closed" | "unknown";
export type ResourceLease = { release(reason?: ResourceReleaseReason): void };
export type NetworkBudgetSnapshot = {
  observedAt: number;
  runId: string | null;
  banks: { kind: NetworkResourceKind; capacity: number; localLimit: number | null; occupied: number; unknown: number;
    slots: { index: number; state: "free" | "held" | "cooldown" | "unknown"; pid: number | null; runId: string | null; alive: boolean | null; heldMs: number | null; cooldownMs: number | null }[] }[];
  lastDenial: { kind: NetworkResourceKind; at: number; reason: "capacity_or_unknown_owner" | "staging_limit_or_io" | "closed" } | null;
  releases: Record<ResourceReleaseReason, number> | null;
};
export type NetworkResourceBudget = {
  tryAcquire(kind: NetworkResourceKind): ResourceLease | null;
  close(): void;
  snapshot?(): Promise<NetworkBudgetSnapshot>;
};

/** Never reclaims slots or invokes admission. Old/foreign owner metadata is
 * unknown; PID liveness alone cannot establish a lease's age or process run. */
export async function readNetworkBudget(options: {
  directory?: string; now?: () => number; isProcessAlive?: (pid: number) => boolean | undefined;
} = {}): Promise<NetworkBudgetSnapshot> {
  const directory = options.directory ?? path.join(bridgeStateDir(os.homedir()), "network-budget-v2");
  const observedAt = (options.now ?? Date.now)();
  let trusted = false;
  try { const stat = await fsp.lstat(directory); trusted = stat.isDirectory() && !stat.isSymbolicLink() && (typeof process.getuid !== "function" || stat.uid === process.getuid()); } catch {}
  const banks: NetworkBudgetSnapshot["banks"] = [];
  for (const kind of Object.keys(NETWORK_RESOURCE_LIMITS) as NetworkResourceKind[]) {
    const slots: NetworkBudgetSnapshot["banks"][number]["slots"] = [];
    for (let index = 0; index < NETWORK_RESOURCE_LIMITS[kind]; index++) {
      const item: typeof slots[number] = { index, state: "unknown", pid: null, runId: null, alive: null, heldMs: null, cooldownMs: null };
      if (trusted) try {
        const slot = path.join(directory, `${kind}-${index}`), stat = await fsp.lstat(slot);
        if (!stat.isDirectory() || stat.isSymbolicLink() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("unknown_slot");
        // At most two entries are needed to distinguish an owner from an
        // ambiguous directory. Do not read arbitrarily many attacker files.
        const dir = await fsp.opendir(slot);
        const owners: string[] = [];
        try { for (let n = 0; n < 2; n++) { const e = await dir.read(); if (!e) break; owners.push(e.name); } } finally { await dir.close(); }
        const match = owners.length === 1 ? /^(owner|cooldown)-(\d+)-(\d+)-([a-f0-9-]{36})$/.exec(owners[0]) : null;
        if (!match) throw new Error("unknown_owner");
        const pid = Number(match[2]), notBefore = Number(match[3]);
        if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(notBefore)) throw new Error("unknown_owner");
        const file = await fsp.open(path.join(slot, owners[0]), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        try {
          const info = await file.stat();
          if (!info.isFile() || info.size > 256 || (typeof process.getuid === "function" && info.uid !== process.getuid())) throw new Error("unknown_owner");
          item.state = match[1] === "cooldown" ? "cooldown" : "held"; item.pid = pid;
          item.alive = (options.isProcessAlive ?? processAlive)(pid) ?? null;
          item.cooldownMs = Math.max(0, notBefore - observedAt);
          const buffer = Buffer.alloc(257), { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
          if (bytesRead > 256) throw new Error("unknown_owner");
          try {
            const meta = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")) as Record<string, unknown>;
            if (meta.schemaVersion === 1 && typeof meta.runId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(meta.runId)) item.runId = meta.runId;
            if (meta.schemaVersion === 1 && typeof meta.acquiredAt === "number" && Number.isSafeInteger(meta.acquiredAt) && meta.acquiredAt > 0 && observedAt >= meta.acquiredAt) item.heldMs = observedAt - meta.acquiredAt;
          } catch { /* Empty old owner files have unknown age/run, never zero. */ }
        } finally { await file.close(); }
      } catch (error) {
        item.state = "unknown"; item.pid = null; item.runId = null; item.alive = null; item.heldMs = null; item.cooldownMs = null;
        // Only a missing SLOT proves free. A disappearing owner is a race,
        // so a read failing after slot inspection remains unknown.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          try { await fsp.lstat(path.join(directory, `${kind}-${index}`)); } catch (missing) { if ((missing as NodeJS.ErrnoException).code === "ENOENT") item.state = "free"; }
        }
      }
      slots.push(item);
    }
    banks.push({ kind, capacity: NETWORK_RESOURCE_LIMITS[kind], localLimit: null, occupied: slots.filter(s => s.state === "held" || s.state === "cooldown").length, unknown: slots.filter(s => s.state === "unknown").length, slots });
  }
  return { observedAt, runId: null, banks, lastDenial: null, releases: null };
}

export function processAlive(pid: number): boolean | undefined {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined; }
}

/** Fixed slot banks shared by cooperating CC/Codex processes. Unknown ownership
 * is occupied. A reused PID remains occupied rather than risking live reclamation. */
export function createNetworkResourceBudget(options: {
  directory?: string;
  processId?: number;
  isProcessAlive?: (pid: number) => boolean | undefined;
  now?: () => number;
  limits?: Partial<Record<NetworkResourceKind, number>>;
  runId?: string;
} = {}): NetworkResourceBudget {
  const directory = options.directory ?? path.join(bridgeStateDir(os.homedir()), "network-budget-v2");
  const pid = options.processId ?? process.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("network_budget_invalid_owner");
  const alive = options.isProcessAlive ?? processAlive;
  const now = options.now ?? Date.now;
  const leases = new Set<ResourceLease>();
  const runId = options.runId && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(options.runId) ? options.runId : randomUUID();
  let lastDenial: NetworkBudgetSnapshot["lastDenial"] = null;
  const releases: NonNullable<NetworkBudgetSnapshot["releases"]> = { completed: 0, canceled: 0, deadline: 0, error: 0, closed: 0, unknown: 0 };
  let closed = false;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const root = fs.lstatSync(directory);
  if (!root.isDirectory() || root.isSymbolicLink() ||
      (typeof process.getuid === "function" && root.uid !== process.getuid()))
    throw new Error("network_budget_unsafe_directory");

  function removeOwner(slot: string, owner: string): void {
    // Never remove the directory after a failed unlink: another contender may
    // already have reclaimed it and published a different owner inside it.
    try { fs.unlinkSync(path.join(slot, owner)); } catch { return; }
    try { fs.rmdirSync(slot); } catch { /* new owner or another reclaimer won */ }
  }
  function reclaim(slot: string): void {
    try {
      const stat = fs.lstatSync(slot);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return;
      const entries = fs.readdirSync(slot);
      if (entries.length !== 1) return;
      const owner = entries[0];
      const match = /^(owner|cooldown)-(\d+)-(\d+)-([a-f0-9-]{36})$/.exec(owner);
      if (!match || !fs.lstatSync(path.join(slot, owner)).isFile()) return;
      const ownerPid = Number(match[2]);
      const notBefore = Number(match[3]);
      if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0 || !Number.isSafeInteger(notBefore) || now() < notBefore) return;
      if (match[1] === "owner" && alive(ownerPid) !== false) return;
      removeOwner(slot, owner);
    } catch { /* unreadable or unknown slots stay occupied */ }
  }
  function cleanStaging(): boolean {
    // Bound work per admission. This is not an absolute inode cap: concurrent
    // processes may each publish one temporary directory before the next scan.
    const entries = fs.opendirSync(directory);
    try {
      for (let scanned = 0; scanned < 256; scanned++) {
        const entry = entries.readSync();
        if (!entry) return true;
        const match = /^pending-(\d+)-([a-f0-9-]{36})$/.exec(entry.name);
        const ownerPid = match ? Number(match[1]) : 0;
        if (!match || !Number.isSafeInteger(ownerPid) || ownerPid <= 0 || !entry.isDirectory() || alive(ownerPid) !== false) continue;
        const staging = path.join(directory, entry.name);
        try {
          const owners = fs.readdirSync(staging);
          if (owners.length === 0) fs.rmdirSync(staging);
          else if (owners.length === 1 && new RegExp(`^owner-${match[1]}-\\d+-${match[2]}$`).test(owners[0])) removeOwner(staging, owners[0]);
        } catch { /* another cleaner won; never recurse into unknown contents */ }
      }
      return false;
    } finally { entries.closeSync(); }
  }

  return {
    tryAcquire(kind) {
      if (closed) { lastDenial = { kind, at: now(), reason: "closed" }; return null; }
      const maximum = NETWORK_RESOURCE_LIMITS[kind];
      if (maximum === undefined) throw new Error("network_budget_unknown_resource");
      const configured = options.limits?.[kind];
      const limit = configured === undefined ? maximum
        : Number.isSafeInteger(configured) ? Math.max(0, Math.min(maximum, configured)) : 0;
      try { if (!cleanStaging()) { lastDenial = { kind, at: now(), reason: "staging_limit_or_io" }; return null; } } catch { lastDenial = { kind, at: now(), reason: "staging_limit_or_io" }; return null; }
      const notBefore = kind.endsWith("Dial") ? now() + 1000 : 0;
      const nonce = randomUUID();
      const owner = `owner-${pid}-${notBefore}-${nonce}`;
      // Publish a complete directory with an atomic rename. There is never an
      // ownerless slot if the process dies between mkdir and writing metadata.
      for (let index = 0; index < limit; index++) {
        // Ownership is in the staging name before the first filesystem write,
        // so a crash immediately after mkdir is reclaimable without guessing.
        const staging = path.join(directory, `pending-${pid}-${nonce}`);
        let staged = false;
        let ownerWritten = false;
        try {
          fs.mkdirSync(staging, { mode: 0o700 });
          staged = true;
          fs.writeFileSync(path.join(staging, owner), JSON.stringify({ schemaVersion: 1, runId, acquiredAt: now() }), { flag: "wx", mode: 0o600 });
          ownerWritten = true;
          const slot = path.join(directory, `${kind}-${index}`);
          reclaim(slot);
          try { fs.renameSync(staging, slot); } catch { continue; }
          let released = false;
          const lease: ResourceLease = { release(reason = "unknown") {
            if (released) return;
            released = true;
            leases.delete(lease);
            releases[Object.hasOwn(releases, reason) ? reason : "unknown"]++;
            if (notBefore > now()) {
              try { fs.renameSync(path.join(slot, owner), path.join(slot, `cooldown-${pid}-${notBefore}-${nonce}`)); } catch { /* fail closed */ }
            } else removeOwner(slot, owner);
          } };
          leases.add(lease);
          return lease;
        } catch { /* admission failure never starts work */ }
        finally {
          if (staged) {
            if (ownerWritten) removeOwner(staging, owner);
            else { try { fs.rmdirSync(staging); } catch { /* absent or occupied */ } }
          }
        }
      }
      lastDenial = { kind, at: now(), reason: "capacity_or_unknown_owner" };
      return null;
    },
    close() { closed = true; for (const lease of [...leases]) lease.release("closed"); },
    async snapshot() {
      const snapshot = await readNetworkBudget({ directory, now, isProcessAlive: alive });
      for (const bank of snapshot.banks) {
        const configured = options.limits?.[bank.kind];
        bank.localLimit = configured === undefined ? bank.capacity : Number.isSafeInteger(configured) ? Math.max(0, Math.min(bank.capacity, configured)) : 0;
      }
      return { ...snapshot, runId, lastDenial: lastDenial ? { ...lastDenial } : null, releases: { ...releases } };
    },
  };
}

/** Admission lasts through consumption, cancellation, errors, or a fixed body
 * deadline. Returning response headers alone does not return the HTTP slot. */
export async function fetchWithResourceBudget(
  fetchImpl: typeof fetch,
  budget: NetworkResourceBudget,
  kind: "controlHttp" | "dataHttp",
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
  onRelease?: () => void | Promise<void>,
  deadlineMs = 30_000,
): Promise<Response> {
  const lease = budget.tryAcquire(kind);
  if (!lease) throw new Error("network_http_budget_exhausted");
  const controller = new AbortController();
  const signals = [controller.signal, init?.signal, input instanceof Request ? input.signal : undefined].filter((signal): signal is AbortSignal => !!signal);
  const signal = AbortSignal.any(signals);
  let finishing: Promise<void> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout>;
  const finish = (reason: ResourceReleaseReason = "completed") => finishing ??= (async () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    try { await onRelease?.(); } finally { lease.release(reason); }
  })();
  const onAbort = () => {
    void reader?.cancel(signal.reason).catch(() => {});
    void finish(controller.signal.aborted ? "deadline" : "canceled").catch(() => {});
  };
  timer = setTimeout(() => controller.abort(new Error("network_http_deadline")), Math.max(1, Math.min(30_000, deadlineMs)));
  timer.unref?.();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    signal.throwIfAborted();
    const response = await fetchImpl(input, { ...init, signal });
    if (signal.aborted) { void response.body?.cancel().catch(() => {}); signal.throwIfAborted(); }
    if (!response.body) { await finish(); return response; }
    reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(stream) {
        try {
          signal.throwIfAborted();
          const item = await reader!.read();
          // Cancellation resolves an outstanding read as EOF. It must not turn
          // a timed-out transfer into a successful, truncated response.
          signal.throwIfAborted();
          if (item.done) { await finish(); signal.throwIfAborted(); stream.close(); }
          else stream.enqueue(item.value);
        } catch (error) { await finish("error"); stream.error(error); }
      },
      async cancel(reason) { try { await reader!.cancel(reason); } finally { await finish("canceled"); } },
    }, { highWaterMark: 0 });
    const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    Object.defineProperties(wrapped, { url: { value: response.url }, redirected: { value: response.redirected }, type: { value: response.type } });
    return wrapped;
  } catch (error) { await finish("error"); throw error; }
}
