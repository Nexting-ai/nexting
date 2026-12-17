import {
  CLAUDE_1H_CACHE_TTL_MS, SessionSnapshotStoreV2, defaultTestRegistryPath, readTestRegistry, estimateSessionCost,
  type NativeSnapshotEngineId, type TrustedSnapshotAuthScope, type SessionRef,
} from "../scheduler/index.js";
import type { SessionInfo } from "../types.js";

type Options = {
  dbPath: string;
  computerId: string;
  engine: NativeSnapshotEngineId;
  accountScope: () => string | null;
  indexFiles?: (ids: ReadonlySet<string>) => Promise<ReadonlyMap<string, string | Error>>;
  findFile?: (id: string) => Promise<string | null>;
  registryPath?: string;
};

type ManagedRow = Pick<SessionInfo, "sessionId" | "cwd" | "origin" | "title" | "archived" | "status">;
type SnapshotRow = ManagedRow & Pick<SessionInfo, "openIn" | "controllable" | "activeFlags">;
type Completion = { endedAt: number; consumed?: boolean };
type ManagedObservation = { completion?: Completion; earlier?: Completion[]; scope: string | null; row: ManagedRow; launchWorkspaceDir?: string; startedAt?: number; catalogMetaAt?: number };

// Share completion identities with in-flight writers. Equal timestamps still
// represent distinct turns, and a committed batch must not transfer twice.
function earlierTurns(entry?: ManagedObservation) {
  return entry?.earlier?.filter(turn => !turn.consumed) ?? [];
}

function activeLifecycle(row: SnapshotRow, running = false) {
  if (row.activeFlags?.some(flag => flag === "waitingOnApproval" || flag === "waitingOnUserInput")) return "waiting_user";
  return running || row.status === "running" ? "working" : undefined;
}

type RuntimeObservation = {
  state: "working" | "waiting_user" | "idle" | "closed";
  pidAlive: boolean;
  managed: boolean;
  transitionAt: number;
  managedEndedAt?: number;
};
const isProvisional = (id: string) => id === "new" || id.startsWith("new:");
const observationKey = (ref: SessionRef) => JSON.stringify([ref.accountScope, ref.sessionId.toLowerCase()]);

const sidebarStates = new WeakMap<Map<string, number>, Map<string, string>>();

export function updateSidebarObservation(times: Map<string, number>, conversationId: string,
    state: { status: string; activeFlags?: readonly string[] } | undefined) {
  const id = conversationId.toLowerCase();
  let states = sidebarStates.get(times);
  if (!states || !times.size) {
    states = new Map();
    sidebarStates.set(times, states);
  }
  if (state === undefined) {
    times.delete(id);
    states.delete(id);
    return;
  }
  // Only a new runtime state advances the clock. Cached probes cannot renew the TTL.
  const signature = JSON.stringify([state.status, state.activeFlags ?? []]);
  const previous = times.get(id);
  if (previous !== undefined && states.get(id) === signature) return;
  states.set(id, signature);
  times.delete(id);
  times.set(id, Math.max(Date.now(), (previous ?? 0) + 1));
  if (times.size > 2048) {
    const oldest = times.keys().next().value!;
    times.delete(oldest);
    states.delete(oldest);
  }
}

export class SessionSnapshotService extends SessionSnapshotStoreV2 {
  private stopped = false;
  private latestScan = 0;
  private readonly managedRows = new Map<string, ManagedObservation>();
  private readonly exiting = new Map<string, ManagedObservation>();
  private readonly pendingActive = new Map<string, { scan: number; at: number; state: "working" | "waiting_user" }>();
  private readonly observations = new Map<string, RuntimeObservation>();
  private work = Promise.resolve();

  constructor(private readonly options: Options) {
    super({ dbPath: options.dbPath });
  }

  private enqueue(job: () => Promise<void>) {
    const result = this.work.then(async () => { if (!this.stopped) await job(); });
    this.work = result.catch(() => {});
    return result;
  }

  private async indexRecords(ids: ReadonlySet<string>) {
    try {
      return await this.options.indexFiles?.(ids);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("record_lookup_failed");
      return new Map([...ids].map(id => [id, failure]));
    }
  }

  private async lookupRecord(id: string, index?: ReadonlyMap<string, string | Error>) {
    try {
      const file = index ? index.get(id) : await this.options.findFile?.(id);
      if (file instanceof Error) throw file;
      return { recordPath: file || null, readError: undefined };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? (err as Error)?.message;
      const readError = ["ambiguous_session", "EACCES", "EPERM", "ENOENT", "ENOTDIR", "ELOOP", "EIO"].includes(code) ? code : "record_lookup_failed";
      return { recordPath: null, readError };
    }
  }

  // Dispatch must see runner starts even while the directory writer is awaiting I/O.
  override readDispatchCards(auth: TrustedSnapshotAuthScope, sessionId?: string) {
    const result = super.readDispatchCards(auth, sessionId);
    for (const [index, card] of result.cards.entries()) {
      if (card.ref.engine !== this.options.engine || card.ref.computerId !== this.options.computerId ||
          card.readStatus === "unreadable" || card.lifecycle === "archived" || card.lifecycle === "waiting_user") continue;
      const key = observationKey(card.ref);
      // Completion timestamps precede the SQLite write. Only the writer releases the dispatch block.
      const entry = this.managedRows.get(key) ?? this.exiting.get(key);
      const pending = this.pendingActive.get(key);
      const last = this.observations.get(key);
      if (entry && (entry.row.status === "running" || this.options.engine === "codex")) {
        result.cards[index] = { ...card, lifecycle: "working" };
      } else if (!entry && pending && pending.at >= (last?.transitionAt ?? 0) && pending.at > (last?.managedEndedAt ?? 0)) {
        result.cards[index] = { ...card, lifecycle: pending.state };
      }
    }
    return result;
  }

  // A whole turn can fit between two directory reads. Record it on the runner thread.
  notifyManagedTurnStarted(sessionId: string, cwd = "") {
    if (this.stopped || !sessionId) return;
    const { computerId, engine, accountScope } = this.options;
    const scope = accountScope();
    const key = observationKey({ accountScope: scope, computerId, engine, sessionId });
    const prior = this.managedRows.get(key);
    const earlier = earlierTurns(prior);
    if (prior?.completion && !prior.completion.consumed &&
        (engine === "codex" || prior.row.status === "running")) earlier.push(prior.completion);
    this.managedRows.set(key, { scope, earlier, startedAt: Date.now(), launchWorkspaceDir: prior?.launchWorkspaceDir || cwd.trim(),
      row: { title: null, ...prior?.row, sessionId,
        cwd: cwd || prior?.row.cwd || "", status: "running" } });
  }

  notifySessionRekey(oldId: string, newId: string) {
    if (this.stopped || !newId || oldId === newId) return;
    const { computerId, engine, accountScope } = this.options;
    const owner = { accountScope: accountScope(), computerId, engine };
    const key = observationKey({ ...owner, sessionId: oldId });
    const entry = this.managedRows.get(key);
    if (!entry) return;
    this.managedRows.delete(key);
    this.managedRows.set(observationKey({ ...owner, sessionId: newId }), {
      ...entry, row: { ...entry.row, sessionId: newId },
    });
  }

  notifyManagedTurnCompleted(sessionId: string, finishedAt = Date.now()) {
    const { computerId, engine, accountScope } = this.options;
    const key = observationKey({ accountScope: accountScope(), computerId, engine, sessionId });
    const entry = this.managedRows.get(key);
    if (entry && (engine === "codex" || entry.row.status === "running")) entry.completion ??= { endedAt: finishedAt };
  }

  triggerSnapshotLiveReconcile(rows: readonly SessionInfo[], observedAt = Date.now(), runningIds: Iterable<string> = [],
    sessionObservedAt?: ReadonlyMap<string, number>, catalogIds?: ReadonlySet<string>,
    listedTimes?: ReadonlyMap<string, number>) {
    const { engine, computerId, accountScope, registryPath } = this.options;
    const scan = ++this.latestScan;
    const scope = accountScope();
    const managed = new Set([...runningIds].map(id => id.toLowerCase()));
    const liveAt = Date.now();
    // Record transitions synchronously. Only directory reads may be coalesced.
    const current: SnapshotRow[] = rows.filter(row => row.status !== "pending" && row.sessionId && !isProvisional(row.sessionId))
      .map(row => ({ ...row, activeFlags: row.activeFlags?.slice() }));
    const listed = new Set<string>();
    const pendingKeys: string[] = [];
    // A second event can mutate the producer's map before this scan commits.
    const sidebarTimes = sessionObservedAt && new Map(sessionObservedAt);
    const catalogClock = (row: SnapshotRow, previous?: RuntimeObservation) => {
      const { sessionId } = row;
      const last = previous?.transitionAt ?? 0;
      const id = sessionId.toLowerCase();
      const sidebar = sidebarTimes?.get(sessionId) ?? sidebarTimes?.get(id);
      const catalog = listed.has(id) && (!catalogIds || catalogIds.has(id)) ? listedTimes?.get(id) ?? observedAt : 0;
      // Order equal-time observations by blocking priority, without advancing
      // the sample time or allowing a cached idle replay to dismiss approval.
      if (sidebar === last && sidebar > catalog) {
        const state = activeLifecycle(row);
        if (state === "waiting_user" || (state === "working" && previous?.state !== "waiting_user")) return sidebar;
      }
      return sidebar !== undefined && sidebar > catalog && sidebar > last ? sidebar : catalog;
    };
    for (const [index, row] of current.entries()) {
      const { sessionId, status } = row;
      const id = sessionId.toLowerCase();
      listed.add(id);
      const key = observationKey({ accountScope: scope, computerId, engine, sessionId });
      const prior = this.managedRows.get(key);
      // Directory placeholders must preserve the runner's workspace until a transcript exists.
      const catalogMetaAt = listedTimes?.get(id) ?? observedAt;
      const stale = catalogMetaAt < (prior?.catalogMetaAt ?? 0);
      const cwd = !stale && row.cwd?.trim() ? row.cwd : prior?.row.cwd ?? "";
      const origin = stale ? prior?.row.origin : row.origin || prior?.row.origin;
      const title = stale ? prior?.row.title ?? null : row.title?.trim() ? row.title : prior?.row.title ?? row.title;
      const archived = stale ? prior?.row.archived : row.archived ?? prior?.row.archived;
      if (prior) current[index] = { ...row, cwd, origin, title, archived };
      if (!managed.has(id)) {
        const state = activeLifecycle(row);
        const at = catalogClock(row, this.observations.get(key));
        // The previous writer can remove the managed overlay while this scan
        // is awaiting its index. Keep the newer signal under its own scan ID.
        if (state && at > (prior?.completion?.endedAt ?? 0) && at >= (this.pendingActive.get(key)?.at ?? 0)) {
          this.pendingActive.set(key, { scan, at, state });
          pendingKeys.push(key);
        }
        continue;
      }
      // A Claude runner can stay attached and controllable between managed turns.
      if (engine === "cc" && status === "idle" && prior?.row.status === "running") {
        if (observedAt >= (prior.startedAt ?? 0)) prior.completion ??= { endedAt: liveAt };
        continue;
      }
      this.managedRows.set(key, { scope, earlier: prior?.earlier, completion: prior?.completion, launchWorkspaceDir: prior?.launchWorkspaceDir || cwd.trim(),
        startedAt: prior?.startedAt, catalogMetaAt: stale ? prior?.catalogMetaAt : catalogMetaAt,
        row: { sessionId, cwd, origin, title, archived, status } });
    }
    // Freeze this submission's completions before a later runner callback can end a still-running scan.
    const completions = new Map<string, ManagedObservation>();
    for (const [key, entry] of this.managedRows) {
      if (entry.scope !== scope || isProvisional(entry.row.sessionId)) continue;
      if (!managed.has(entry.row.sessionId.toLowerCase()) && observedAt >= (entry.startedAt ?? 0)) entry.completion ??= { endedAt: liveAt };
      if (entry.completion) completions.set(key, entry);
    }
    return this.enqueue(async () => {
      if (scope !== accountScope()) return;
      const superseded = scan !== this.latestScan;
      for (const [key, entry] of completions) {
        if (entry.completion?.consumed) {
          completions.delete(key);
          continue;
        }
        if (this.managedRows.get(key) !== entry) continue;
        const id = entry.row.sessionId.toLowerCase();
        if (!listed.has(id)) {
          // A missing catalog row cannot prove a live process. Recheck its transcript on disk.
          current.push({ ...entry.row, status: "idle" });
        }
      }
      if (!current.length) return;
      const registry = readTestRegistry(registryPath ?? defaultTestRegistryPath()).registry;
      const ids = new Set(current.map(row => row.sessionId));
      const index = superseded ? undefined : await this.indexRecords(ids);
      for (const row of current) {
        if (this.stopped || scope !== accountScope()) break;
        const ref: SessionRef = { accountScope: scope, computerId, engine, sessionId: row.sessionId };
        const record = superseded ? undefined : await this.lookupRecord(row.sessionId, index);
        if (this.stopped || scope !== accountScope()) break;
        const key = observationKey(ref);
        const prev = this.observations.get(key);
        const isManaged = managed.has(row.sessionId.toLowerCase());
        const finished = completions.get(key);
        if (isManaged && !this.managedRows.has(key)) continue;
        if (finished && this.managedRows.get(key) !== finished) continue;

        const becameUnmanaged = !isManaged && (!!finished || prev?.managed);
        const finishedAt = finished?.completion?.endedAt ?? liveAt;
        const last = prev?.transitionAt ?? 0;
        const id = row.sessionId.toLowerCase();
        const catalogMetaAt = listed.has(id) ? listedTimes?.get(id) ?? observedAt : finished?.catalogMetaAt;
        const catalog = { catalogMetaAt, workspaceDir: row.cwd, origin: row.origin, title: row.title, archived: row.archived };
        // A later scan owns the managed edge, but may omit this catalog row.
        if (superseded && (isManaged || finished || prev?.managed || this.managedRows.has(key))) {
          if (listed.has(id)) await this.observeCatalog(ref, catalog, registry);
          continue;
        }
        const catalogAt = catalogClock(row, prev);
        // A managed completion is an idle observation, not a refresh of the cached catalog row.
        const managedEndedAt = engine !== "codex" || isManaged ? undefined :
          becameUnmanaged ? Math.max(finishedAt, last) : prev?.managedEndedAt;
        const ended = managedEndedAt !== undefined && catalogAt <= managedEndedAt;
        const active = ended ? undefined : activeLifecycle(row, engine === "codex" && isManaged);
        const open = ended && !finished && prev?.managedEndedAt !== undefined ? prev.pidAlive :
          !!row.controllable || !!row.openIn || row.status === "running" || !!active;
        const state = active ?? (open ? "idle" : "closed");
        const rowObservedAt = isManaged ? Math.max(liveAt, last) :
          ended ? managedEndedAt : becameUnmanaged && engine !== "codex" ? Math.max(finishedAt, catalogAt, last + 1) : catalogAt;
        const live = { ref, observedAt: rowObservedAt, pidAlive: open, state } as const;
        if (superseded && (rowObservedAt < last || prev?.state === state)) {
          await this.observeCatalog(ref, catalog, registry);
          continue;
        }
        if (!prev || rowObservedAt >= last) {
          this.observations.set(key, { state, pidAlive: open, managed: isManaged, transitionAt: rowObservedAt,
            managedEndedAt: ended ? managedEndedAt : undefined });
        }
        if (!record) {
          await this.observeCatalog(ref, { ...catalog, live }, registry);
          continue;
        }
        const { recordPath, readError } = record;
        const earlier = earlierTurns(this.managedRows.get(key));
        await this.ingest(ref, {
          catalogLaunchWorkspaceDir: this.managedRows.get(key)?.launchWorkspaceDir,
          priorManagedTurns: earlier.map(turn => turn.endedAt),
          managedTurnEndedAt: finished?.completion?.endedAt,
          managedTurnCompleted: !!finished && (engine === "codex" || finished.row.status === "running"),
          ...catalog,
          ...(!recordPath && !readError && isManaged && open && !row.archived
            ? { awaitingTranscript: true } : { recordPath, readError }),
          live,
        }, registry);
        for (const turn of earlier) turn.consumed = true;
        if (finished) {
          finished.completion!.consumed = true;
          if (this.managedRows.get(key) === finished) this.managedRows.delete(key);
        }
      }
    }).finally(() => {
      for (const key of pendingKeys) if (this.pendingActive.get(key)?.scan === scan) this.pendingActive.delete(key);
    });
  }

  notifySnapshotProcessExited(sessionId: string) {
    const { computerId, engine, accountScope } = this.options;
    const ref = { computerId, engine, accountScope: accountScope(), sessionId };
    const key = observationKey(ref);
    // Transfer ownership to the exit writer. A writer already inside ingest may still consume it first.
    const pending = this.managedRows.get(key);
    this.managedRows.delete(key);
    if (isProvisional(sessionId)) return this.work;
    if (pending) this.exiting.set(key, pending);
    const observedAt = Math.max(Date.now(), (this.observations.get(key)?.transitionAt ?? 0) + 1);
    const exit: RuntimeObservation = { state: "closed", pidAlive: false, managed: false, transitionAt: observedAt };
    this.observations.set(key, exit);
    return this.enqueue(async () => {
      // An older directory scan may have completed while the exit waited for the writer.
      exit.transitionAt = Math.max(observedAt, this.observations.get(key)?.transitionAt ?? 0);
      this.observations.set(key, exit);
      if (ref.accountScope !== accountScope()) return;
      const record = await this.lookupRecord(sessionId, await this.indexRecords(new Set([sessionId])));
      if (this.stopped || ref.accountScope !== accountScope()) return;
      // A missing file must not erase a more specific lookup error from the last scan.
      const previous = !record.recordPath && !record.readError ? this.get(ref) : undefined;
      const { registry } = readTestRegistry(this.options.registryPath ?? defaultTestRegistryPath());
      const earlier = earlierTurns(pending);
      await this.ingest(ref, {
        priorManagedTurns: earlier.map(turn => turn.endedAt),
        catalogLaunchWorkspaceDir: pending?.launchWorkspaceDir,
        managedTurnEndedAt: pending?.completion?.endedAt,
        managedTurnCompleted: !!pending && !pending.completion?.consumed && (engine === "codex" || pending.row.status === "running"),
        ...(pending?.catalogMetaAt !== undefined && { catalogMetaAt: pending.catalogMetaAt }),
        ...(pending?.row.cwd?.trim() && { workspaceDir: pending.row.cwd }),
        ...(pending?.row.origin && { origin: pending.row.origin }),
        ...(pending?.row.title?.trim() && { title: pending.row.title }),
        ...(pending?.row.archived !== undefined && { archived: pending.row.archived }),
        ...record, ...(previous?.readStatus === "unreadable" ? { readError: previous.readError } : {}),
        live: { ref, state: "closed", pidAlive: false, observedAt: exit.transitionAt },
      }, registry);
      for (const turn of earlier) turn.consumed = true;
    }).finally(() => {
      // Shutdown may skip the queued job entirely. Never clear a replacement exit.
      if (this.exiting.get(key) === pending) this.exiting.delete(key);
    });
  }

  async getDispatchSessionCosts(auth: TrustedSnapshotAuthScope, prompt: string) {
    await this.work;
    const { engine, computerId, accountScope } = this.options;
    if (auth.accountScope !== accountScope()) return [];
    const { cards } = this.enumerateAuthorizedSnapshots(auth, { engines: [engine], computerIds: [computerId] });
    return cards.flatMap(c => c.readStatus === "fresh" ? [{
      sessionId: c.ref.sessionId, engine,
      cost: estimateSessionCost({ engine, model: c.model, contextTokens: c.contextTokens, idleMs: c.idleMs,
        cacheStateHint: c.cacheState, prompt, ...(engine === "cc" ? {
          config: { claudeCacheTtlMode: c.cacheTtlMs === CLAUDE_1H_CACHE_TTL_MS ? "1h" : "5m" },
        } : {}) }),
    }] : []);
  }

  async shutdown() {
    if (this.stopped) return;
    this.stopped = true;
    await this.work;
    this.close();
  }
}
