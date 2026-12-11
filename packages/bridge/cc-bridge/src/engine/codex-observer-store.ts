import {
  payloadDigest,
  scopesEqual,
  type Clock,
  type CodexCapabilities,
  type CodexDelta,
  type CodexEntity,
  type CodexNativePlacement,
  type CodexOperation,
  type CodexPlacement,
  type CodexRequest,
  type CodexRuntime,
  type CodexScope,
  type CodexSnapshot,
  type ObservationOpened,
} from "./codex-observer-contract.js";
import {
  CodexRequestMap,
  type CodexRequestDraft,
} from "./codex-observer-requests.js";

export const MAX_PENDING_DELTAS = 32;

export type CommandLogEntry = {
  kind: "read" | "observe" | "execute";
  target: Record<string, unknown>;
};
export type ResourceLedgerEntry = {
  kind: "observe-ref" | "observe-release" | "subscribe" | "unsubscribe" | "resource-read" | "resource-cancel";
  observationId?: string;
  scopeThreadId?: string;
  resourceId?: string;
};
export type SemanticNode = {
  type: string;
  key: string;
  orderKey: string;
  placement: CodexNativePlacement;
  text?: string;
  status?: string;
  animating?: boolean;
  enabledActions: string[];
  scrollAnchor?: string;
  expanded?: boolean;
};
export type ObjectStoreState = {
  observationId: string | null;
  projectionEpoch: string | null;
  streamEpoch: string | null;
  revision: number | null;
  entities: Map<string, CodexEntity>;
  placements: CodexPlacement[];
  runtime: CodexRuntime | null;
  realtime: boolean;
  capabilities: CodexCapabilities | null;
  pendingDeltas: CodexDelta[];
  recoverRequested: { projectionEpoch: string; afterRevision: number } | null;
  commandLog: CommandLogEntry[];
  resourceLedger: ResourceLedgerEntry[];
  unresolvedRequests: Map<string, CodexRequest>;
};

type ScopeCache = {
  entities: Map<string, CodexEntity>;
  placements: CodexPlacement[];
  coveredWindows: Map<string, Set<string>>;
  runtime: CodexRuntime | null;
  requests: CodexRequestMap;
  operations: CodexOperation[];
};

function scopeKey(scope: CodexScope): string {
  return [
    scope.nextingAccountId,
    scope.sourceDeviceId,
    scope.engine,
    scope.codexAccountBinding,
    scope.runtimeKind,
    scope.threadId,
  ].join("\0");
}

function coveredWindowKey(window: { start: string; end: string }): string {
  return `${window.start}\0${window.end}`;
}

function cloneEntity(entity: CodexEntity): CodexEntity {
  return { ...entity, publicFields: { ...entity.publicFields } };
}

function streamModeOf(entity: CodexEntity): "append" | "replace" | undefined {
  const mode = entity.publicFields.streamMode;
  return mode === "append" || mode === "replace" ? mode : undefined;
}

function entityText(entity: CodexEntity): string {
  return typeof entity.publicFields.text === "string" ? entity.publicFields.text : "";
}

function mergeEntity(existing: CodexEntity | undefined, incoming: CodexEntity): CodexEntity {
  // Append concatenates; replace is terminal for later appends. Local expanded survives.
  if (!existing) return cloneEntity(incoming);
  const incomingMode = streamModeOf(incoming);
  const existingMode = streamModeOf(existing);
  if (incomingMode === "append" && existingMode === "replace") return cloneEntity(existing);
  const merged = cloneEntity(incoming);
  if (incomingMode === "append") merged.publicFields.text = entityText(existing) + entityText(incoming);
  if (typeof existing.publicFields.expanded === "boolean" && merged.publicFields.expanded === undefined) {
    merged.publicFields.expanded = existing.publicFields.expanded;
  }
  return merged;
}

function clonePlacement(placement: CodexPlacement): CodexPlacement {
  return { ...placement };
}

function cloneRuntime(runtime: CodexRuntime): CodexRuntime {
  return { ...runtime };
}

const WAITING_FLAGS = new Set(["waitingOnApproval", "waitingOnUserInput"]);

function stringFlags(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isCurrentNativeEvidence(evidence: CodexRuntime["evidence"]): boolean {
  return evidence === "native-snapshot" || evidence === "native-event";
}

function sameOwner(a: CodexRuntime, b: CodexRuntime): boolean {
  return a.ownerId === b.ownerId && a.ownerGeneration === b.ownerGeneration;
}

function sameLiveTurn(a: CodexRuntime, b: CodexRuntime): boolean {
  return a.turnId === b.turnId && a.ownerId === b.ownerId && a.ownerGeneration === b.ownerGeneration;
}

function isLiveRuntimeStatus(status: CodexRuntime["status"]): boolean {
  return status === "running" || status === "waiting" || status === "unknown";
}

function hasWaitingFlags(runtime: CodexRuntime | null, entity?: CodexEntity): boolean {
  if (!runtime) return false;
  if (runtime.status === "waiting") return true;
  const runtimeFlags = stringFlags((runtime as CodexRuntime & { activeFlags?: unknown }).activeFlags);
  if (runtimeFlags.some((flag) => WAITING_FLAGS.has(flag))) return true;
  if (entity && stringFlags(entity.publicFields.activeFlags).some((flag) => WAITING_FLAGS.has(flag))) return true;
  return false;
}

function publicSummaryText(entity: CodexEntity): string | undefined {
  const text = entity.publicFields.text;
  if (typeof text === "string" && text.length > 0) return text;
  const summary = entity.publicFields.summary;
  if (typeof summary === "string" && summary.length > 0) return summary;
  return undefined;
}

function workSlotStatus(
  runtime: CodexRuntime | null,
  realtime: boolean,
  waiting: boolean,
): "working" | "paused" | "idle" {
  if (!runtime) return "idle";
  if (runtime.status === "running") {
    if (realtime && !waiting) return "working";
    return "paused";
  }
  if (runtime.status === "waiting" || runtime.status === "unknown") return "paused";
  return "idle";
}

function entityBytes(entity: CodexEntity): string {
  return payloadDigest(entity);
}

function deltaIdentityBytes(delta: CodexDelta): string {
  return payloadDigest({
    upserts: delta.upserts,
    removes: delta.removes,
    placements: delta.placements,
  });
}

function recordsBytes(entities: CodexEntity[], placements: CodexPlacement[]): string {
  const entityMap: Record<string, CodexEntity> = {};
  for (const entity of entities) entityMap[entity.id] = entity;
  const placementMap: Record<string, CodexPlacement> = {};
  for (const placement of placements) placementMap[placement.entityId] = placement;
  return payloadDigest({ entities: entityMap, placements: placementMap });
}

function emptyCache(): ScopeCache {
  return {
    entities: new Map(),
    placements: [],
    coveredWindows: new Map(),
    runtime: null,
    requests: new CodexRequestMap(),
    operations: [],
  };
}

export class CodexObjectStore {
  private readonly clock: Clock;
  private observationId: string | null = null;
  private projectionEpoch: string | null = null;
  private streamEpoch: string | null = null;
  private revision: number | null = null;
  private scope: CodexScope | null = null;
  private windowId: string | null = null;
  private entities = new Map<string, CodexEntity>();
  private placements: CodexPlacement[] = [];
  private runtime: CodexRuntime | null = null;
  private realtime = false;
  private capabilities: CodexCapabilities | null = null;
  private pendingDeltas: CodexDelta[] = [];
  private recoverRequested: { projectionEpoch: string; afterRevision: number } | null = null;
  private commandLog: CommandLogEntry[] = [];
  private resourceLedger: ResourceLedgerEntry[] = [];
  private readonly readonlyCache = new Map<string, ScopeCache>();
  private coveredWindows = new Map<string, Set<string>>();
  private liveCoveredKey: string | null = null;
  private liveTurnEstablished = false;
  private lastCommittedDelta: { revision: number; digest: string } | null = null;
  private readonly liveRequests = new CodexRequestMap();

  constructor(clock: Clock) {
    this.clock = clock;
  }

  applyCapabilities(c: CodexCapabilities): void {
    this.capabilities = c;
  }

  openObservation(opened: ObservationOpened): void {
    this.persistLiveToCache();
    const epochChanged = !this.sameObservation(opened);
    this.setObservation(opened);
    if (epochChanged) {
      this.clearProjectionBuffers();
      this.clearLiveEntities();
      this.hydrateFromCache(opened.scope);
      return;
    }
    if (this.revision === null && this.entities.size === 0) this.hydrateFromCache(opened.scope);
  }

  resetObservation(opened: ObservationOpened): void {
    this.persistLiveToCache();
    this.clearLiveEntities();
    this.clearProjectionBuffers();
    this.setObservation(opened);
  }

  applySnapshot(snapshot: CodexSnapshot): void {
    if (this.isForeignScope(snapshot.scope)) {
      this.writeSnapshotToCache(snapshot);
      return;
    }
    if (!this.epochEquals(snapshot.projectionEpoch)) {
      if (this.projectionEpoch === null) this.writeSnapshotToCache(snapshot);
      return;
    }
    if (this.isStaleOwnerTerminal(snapshot.runtime)) return;
    const windowKey = coveredWindowKey(snapshot.coveredWindow);
    const knownWindow = this.coveredWindows.has(windowKey);
    const isLiveWindow = this.liveCoveredKey === null || this.liveCoveredKey === windowKey;
    if (this.revision === snapshot.revision) {
      if (knownWindow) {
        this.assertCoveredWindowBytes(windowKey, snapshot);
        return;
      }
      this.replaceCoveredWindow(snapshot, false);
      this.liveRequests.ingest(snapshot.unresolvedRequests);
      this.persistLiveToCache();
      return;
    }
    if (!isLiveWindow) {
      if (knownWindow) {
        this.assertCoveredWindowBytes(windowKey, snapshot);
        return;
      }
      this.replaceCoveredWindow(snapshot, false);
      this.liveRequests.ingest(snapshot.unresolvedRequests);
      this.persistLiveToCache();
      return;
    }
    if (this.revision !== null && snapshot.revision < this.revision) return;
    this.replaceCoveredWindow(snapshot, true);
    this.liveRequests.ingest(snapshot.unresolvedRequests);
    this.adoptRuntime(snapshot.runtime, { allowRenew: true, allowTurnReplace: true });
    this.revision = snapshot.revision;
    this.persistLiveToCache();
    this.drainPending();
  }

  applyDelta(delta: CodexDelta): void {
    if (this.isForeignScope(delta.scope)) {
      this.writeDeltaToCache(delta);
      return;
    }
    if (!this.epochEquals(delta.projectionEpoch)) return;
    if (this.revision === null) {
      this.bufferDelta(delta);
      return;
    }
    if (delta.revision === this.revision) {
      this.assertDeltaEntityBytes(delta);
      return;
    }
    if (delta.baseRevision === this.revision) {
      this.commitDelta(delta);
      this.drainPending();
      return;
    }
    this.requestRecover();
  }

  applyRuntime(
    runtime: CodexRuntime,
    observationId: string,
    projectionEpoch: string,
    runtimeScope?: CodexScope,
  ): void {
    if (this.scope !== null && runtimeScope === undefined) return;
    if (runtimeScope && this.isForeignScope(runtimeScope)) {
      this.writeRuntimeToCache(runtimeScope, runtime);
      return;
    }
    if (this.observationId !== observationId) return;
    if (!this.epochEquals(projectionEpoch)) return;
    this.adoptRuntime(runtime, { allowRenew: true, allowTurnReplace: false });
    this.persistLiveToCache();
  }

  applyRequest(request: CodexRequest, requestScope: CodexScope): void {
    if (this.scope === null || this.isForeignScope(requestScope) || this.projectionCleared()) {
      this.writeRequestToCache(request, requestScope);
      return;
    }
    this.liveRequests.apply(request);
    this.persistLiveToCache();
  }

  prepareRequestAnswer(
    request: CodexRequest,
    selected: Record<string, string | readonly string[]>,
  ): CodexRequestDraft {
    if (this.scope !== null && this.projectionCleared()) {
      const key = scopeKey(this.scope);
      const prev = this.cloneCache(this.readonlyCache.get(key) ?? emptyCache());
      const draft = prev.requests.prepareAnswer(request, selected);
      this.readonlyCache.set(key, prev);
      return draft;
    }
    const draft = this.liveRequests.prepareAnswer(request, selected);
    this.persistLiveToCache();
    return draft;
  }

  requestDraft(request: CodexRequest): CodexRequestDraft | undefined {
    return this.liveRequests.getDraft(request);
  }

  applyOperation(operation: CodexOperation): void {
    if (!this.isForeignScope(operation.scope)) return;
    const key = scopeKey(operation.scope);
    const prev = this.cloneCache(this.readonlyCache.get(key) ?? emptyCache());
    prev.operations.push({ ...operation, scope: { ...operation.scope } });
    this.readonlyCache.set(key, prev);
  }

  tick(nowMs?: number): void {
    const now = nowMs ?? this.clock.now();
    if (this.runtime && now >= this.runtime.leaseExpiresAtMs) this.realtime = false;
  }

  snapshotState(): ObjectStoreState {
    return {
      observationId: this.observationId,
      projectionEpoch: this.projectionEpoch,
      streamEpoch: this.streamEpoch,
      revision: this.revision,
      entities: new Map([...this.entities].map(([id, entity]) => [id, cloneEntity(entity)])),
      placements: this.placements.map(clonePlacement),
      runtime: this.runtime ? cloneRuntime(this.runtime) : null,
      realtime: this.realtime,
      capabilities: this.capabilities,
      pendingDeltas: this.pendingDeltas.slice(),
      recoverRequested: this.recoverRequested ? { ...this.recoverRequested } : null,
      commandLog: this.commandLog.map((entry) => ({ ...entry, target: { ...entry.target } })),
      resourceLedger: this.resourceLedger.map((entry) => ({ ...entry })),
      unresolvedRequests: this.liveRequests.unresolvedMap(),
    };
  }

  renderTree(): SemanticNode[] {
    const nodes: SemanticNode[] = [];
    let workEmitted = false;
    for (const placement of this.placements) {
      if (placement.placement === "workingSummary") {
        if (!workEmitted) {
          const work = this.presentWorkNode();
          if (work) nodes.push(work);
          workEmitted = true;
        }
        continue;
      }
      const entity = this.entities.get(placement.entityId);
      if (!entity) continue;
      const text = entity.publicFields.text;
      const status = entity.publicFields.status;
      const node: SemanticNode = {
        type: entity.kind,
        key: entity.id,
        orderKey: placement.orderKey,
        placement: placement.placement,
        enabledActions: [],
      };
      if (typeof text === "string") node.text = text;
      if (typeof status === "string") node.status = status;
      const expanded = entity.publicFields.expanded;
      if (typeof expanded === "boolean") node.expanded = expanded;
      nodes.push(node);
    }
    if (!workEmitted) {
      const work = this.presentWorkNode();
      if (work) nodes.push(work);
    }
    nodes.push(...this.presentRequestNodes());
    return nodes;
  }

  private setObservation(opened: ObservationOpened): void {
    this.observationId = opened.observationId;
    this.projectionEpoch = opened.projectionEpoch;
    this.streamEpoch = opened.streamEpoch;
    this.scope = opened.scope;
    this.windowId = opened.window.windowId;
  }

  private sameObservation(opened: ObservationOpened): boolean {
    return (
      this.observationId === opened.observationId &&
      this.epochEquals(opened.projectionEpoch) &&
      this.streamEpoch === opened.streamEpoch &&
      this.scope !== null &&
      scopesEqual(this.scope, opened.scope)
    );
  }

  private isForeignScope(scope: CodexScope): boolean {
    return this.scope !== null && !scopesEqual(scope, this.scope);
  }

  private isStaleOwnerTerminal(runtime: CodexRuntime | null): boolean {
    if (!this.liveTurnEstablished) return false;
    if (!runtime || !this.runtime) return false;
    if (sameLiveTurn(this.runtime, runtime)) return false;
    return !isLiveRuntimeStatus(runtime.status);
  }

  // Opaque identity: never < or localeCompare.
  private epochEquals(projectionEpoch: string): boolean {
    return this.projectionEpoch === projectionEpoch;
  }

  private adoptRuntime(
    runtime: CodexRuntime | null,
    opts: { allowRenew: boolean; allowTurnReplace: boolean },
  ): void {
    if (runtime == null) {
      this.runtime = null;
      this.realtime = false;
      this.liveTurnEstablished = false;
      return;
    }
    if (this.liveTurnEstablished && this.runtime && !sameLiveTurn(this.runtime, runtime)) {
      if (!opts.allowTurnReplace) return;
      if (!isLiveRuntimeStatus(runtime.status)) return;
    }
    const renew = opts.allowRenew && isCurrentNativeEvidence(runtime.evidence);
    if (!renew && this.runtime && sameOwner(this.runtime, runtime)) {
      this.runtime = { ...runtime, leaseExpiresAtMs: this.runtime.leaseExpiresAtMs };
      this.liveTurnEstablished = true;
      return;
    }
    this.runtime = cloneRuntime(runtime);
    this.liveTurnEstablished = true;
    if (renew) {
      this.realtime = this.clock.now() < runtime.leaseExpiresAtMs && isLiveRuntimeStatus(runtime.status);
      return;
    }
    this.realtime = false;
  }

  private chooseWorkEntity(): CodexEntity | undefined {
    const workPlacements = this.placements.filter((item) => item.placement === "workingSummary");
    const turnId = this.runtime?.turnId;
    if (turnId) {
      for (const placement of workPlacements) {
        const entity = this.entities.get(placement.entityId);
        if (entity?.turnId === turnId) return entity;
      }
      return undefined;
    }
    let last: CodexEntity | undefined;
    for (const placement of workPlacements) {
      const entity = this.entities.get(placement.entityId);
      if (entity) last = entity;
    }
    return last;
  }

  private presentRequestNodes(): SemanticNode[] {
    const nodes: SemanticNode[] = [];
    for (const [key, request] of this.liveRequests.unresolvedMap()) {
      const placement = request.blocking ? "approval" : "question";
      nodes.push({
        type: placement,
        key,
        orderKey: key,
        placement,
        enabledActions: [],
      });
    }
    return nodes;
  }

  private presentWorkNode(): SemanticNode | null {
    const runtime = this.runtime;
    const chosen = this.chooseWorkEntity();
    const waiting = hasWaitingFlags(runtime, chosen);
    const status = workSlotStatus(runtime, this.realtime, waiting);
    const animating = Boolean(this.realtime && runtime?.status === "running" && !waiting);
    const summary = chosen ? publicSummaryText(chosen) : undefined;
    if (!summary && !isLiveRuntimeStatus(runtime?.status ?? "idle")) return null;
    const placement = chosen
      ? this.placements.find((item) => item.entityId === chosen.id && item.placement === "workingSummary")
      : undefined;
    const node: SemanticNode = {
      type: summary && chosen ? chosen.kind : "workingFallback",
      key: "workingSummary",
      orderKey: placement?.orderKey ?? "workingSummary",
      placement: "workingSummary",
      status,
      animating,
      enabledActions: [],
    };
    if (summary) node.text = summary;
    return node;
  }

  private clearProjectionBuffers(): void {
    this.pendingDeltas = [];
    this.recoverRequested = null;
    this.revision = null;
    this.lastCommittedDelta = null;
  }

  private clearLiveEntities(): void {
    this.entities = new Map();
    this.placements = [];
    this.runtime = null;
    this.realtime = false;
    this.coveredWindows = new Map();
    this.liveCoveredKey = null;
    this.liveTurnEstablished = false;
    this.liveRequests.clear();
  }

  private replaceCoveredWindow(snapshot: CodexSnapshot, moveLive: boolean): void {
    const key = coveredWindowKey(snapshot.coveredWindow);
    const previousIds = this.coveredWindows.get(key) ?? new Set<string>();
    for (const id of previousIds) this.entities.delete(id);
    this.placements = this.placements.filter((placement) => !previousIds.has(placement.entityId));
    for (const entity of snapshot.entities) this.entities.set(entity.id, cloneEntity(entity));
    const incomingIds = new Set(snapshot.entities.map((entity) => entity.id));
    this.placements = this.placements.filter((placement) => !incomingIds.has(placement.entityId));
    this.placements.push(...snapshot.placements.map(clonePlacement));
    this.coveredWindows.set(key, incomingIds);
    if (moveLive) this.liveCoveredKey = key;
  }

  private commitDelta(delta: CodexDelta): void {
    for (const entity of delta.upserts) {
      this.entities.set(entity.id, mergeEntity(this.entities.get(entity.id), entity));
    }
    for (const remove of delta.removes) {
      const existing = this.entities.get(remove.id);
      if (!existing || existing.version !== remove.version) continue;
      this.entities.delete(remove.id);
      this.placements = this.placements.filter((placement) => placement.entityId !== remove.id);
    }
    for (const placement of delta.placements) {
      const index = this.placements.findIndex((item) => item.entityId === placement.entityId);
      if (index >= 0) this.placements[index] = clonePlacement(placement);
      else this.placements.push(clonePlacement(placement));
    }
    if (this.liveCoveredKey) {
      const ids = this.coveredWindows.get(this.liveCoveredKey) ?? new Set<string>();
      for (const entity of delta.upserts) ids.add(entity.id);
      for (const remove of delta.removes) ids.delete(remove.id);
      this.coveredWindows.set(this.liveCoveredKey, ids);
    }
    this.revision = delta.revision;
    this.lastCommittedDelta = { revision: delta.revision, digest: deltaIdentityBytes(delta) };
    this.persistLiveToCache();
  }

  private bufferDelta(delta: CodexDelta): void {
    if (this.pendingDeltas.length >= MAX_PENDING_DELTAS) {
      this.pendingDeltas.shift();
      this.requestRecover();
    }
    this.pendingDeltas.push(delta);
  }

  private drainPending(): void {
    let progressed = true;
    while (progressed) {
      progressed = false;
      const remaining: CodexDelta[] = [];
      for (const delta of this.pendingDeltas) {
        if (!this.epochEquals(delta.projectionEpoch)) continue;
        if (this.revision === null) {
          remaining.push(delta);
          continue;
        }
        if (delta.revision === this.revision) {
          this.assertDeltaEntityBytes(delta);
          progressed = true;
          continue;
        }
        if (delta.baseRevision === this.revision) {
          this.commitDelta(delta);
          progressed = true;
          continue;
        }
        remaining.push(delta);
      }
      this.pendingDeltas = remaining;
    }
    if (this.revision !== null && this.pendingDeltas.length > 0) this.requestRecover();
  }

  private requestRecover(): void {
    const projectionEpoch = this.projectionEpoch;
    if (projectionEpoch === null) return;
    const afterRevision = this.revision ?? 0;
    if (
      this.recoverRequested &&
      this.recoverRequested.projectionEpoch === projectionEpoch &&
      this.recoverRequested.afterRevision === afterRevision
    ) {
      return;
    }
    this.recoverRequested = { projectionEpoch, afterRevision };
    this.commandLog.push({
      kind: "read",
      target: { projectionEpoch, afterRevision },
    });
  }

  private assertCoveredWindowBytes(windowKey: string, snapshot: CodexSnapshot): void {
    const ids = this.coveredWindows.get(windowKey) ?? new Set<string>();
    const currentEntities: CodexEntity[] = [];
    for (const id of ids) {
      const entity = this.entities.get(id);
      if (entity) currentEntities.push(entity);
    }
    const currentPlacements = this.placements.filter((placement) => ids.has(placement.entityId));
    if (
      recordsBytes(currentEntities, currentPlacements) !==
      recordsBytes(snapshot.entities, snapshot.placements)
    ) {
      throw new Error("projection_revision_conflict");
    }
  }

  private assertDeltaEntityBytes(delta: CodexDelta): void {
    if (this.lastCommittedDelta && this.lastCommittedDelta.revision === delta.revision) {
      if (this.lastCommittedDelta.digest !== deltaIdentityBytes(delta)) {
        throw new Error("projection_revision_conflict");
      }
      return;
    }
    for (const upsert of delta.upserts) {
      const existing = this.entities.get(upsert.id);
      if (!existing || entityBytes(existing) !== entityBytes(upsert)) {
        throw new Error("projection_revision_conflict");
      }
    }
    for (const placement of delta.placements) {
      const existing = this.placements.find((item) => item.entityId === placement.entityId);
      if (!existing || payloadDigest(existing) !== payloadDigest(placement)) {
        throw new Error("projection_revision_conflict");
      }
    }
  }

  private projectionCleared(): boolean {
    return this.revision === null && this.entities.size === 0;
  }

  private writeRequestToCache(request: CodexRequest, requestScope: CodexScope): void {
    const key = scopeKey(requestScope);
    const prev = this.cloneCache(this.readonlyCache.get(key) ?? emptyCache());
    prev.requests.apply(request);
    this.readonlyCache.set(key, prev);
  }

  private persistLiveToCache(): void {
    if (!this.scope) return;
    if (this.projectionCleared()) {
      if (this.liveRequests.isEmpty()) return;
      const prev = this.readonlyCache.get(scopeKey(this.scope));
      if (!prev) {
        const cache = emptyCache();
        cache.requests = this.liveRequests.clone();
        this.readonlyCache.set(scopeKey(this.scope), cache);
        return;
      }
      const next = this.cloneCache(prev);
      next.requests.mergeFrom(this.liveRequests);
      this.readonlyCache.set(scopeKey(this.scope), next);
      return;
    }
    const prev = this.readonlyCache.get(scopeKey(this.scope));
    this.readonlyCache.set(scopeKey(this.scope), {
      entities: new Map([...this.entities].map(([id, entity]) => [id, cloneEntity(entity)])),
      placements: this.placements.map(clonePlacement),
      coveredWindows: new Map([...this.coveredWindows].map(([key, ids]) => [key, new Set(ids)])),
      runtime: this.runtime ? cloneRuntime(this.runtime) : null,
      requests: this.liveRequests.clone(),
      operations: prev ? prev.operations.map((operation) => ({ ...operation, scope: { ...operation.scope } })) : [],
    });
  }

  private hydrateFromCache(scope: CodexScope): void {
    const cached = this.readonlyCache.get(scopeKey(scope));
    if (!cached) {
      this.clearLiveEntities();
      this.realtime = false;
      return;
    }
    this.entities = new Map([...cached.entities].map(([id, entity]) => [id, cloneEntity(entity)]));
    this.placements = cached.placements.map(clonePlacement);
    this.coveredWindows = new Map([...cached.coveredWindows].map(([key, ids]) => [key, new Set(ids)]));
    this.runtime = cached.runtime ? cloneRuntime(cached.runtime) : null;
    this.realtime = false;
    this.liveCoveredKey = null;
    this.liveTurnEstablished = false;
    this.liveRequests.replaceFrom(cached.requests);
  }

  private cloneCache(cache: ScopeCache): ScopeCache {
    return {
      entities: new Map([...cache.entities].map(([id, entity]) => [id, cloneEntity(entity)])),
      placements: cache.placements.map(clonePlacement),
      coveredWindows: new Map([...cache.coveredWindows].map(([key, ids]) => [key, new Set(ids)])),
      runtime: cache.runtime ? cloneRuntime(cache.runtime) : null,
      requests: cache.requests.clone(),
      operations: cache.operations.map((operation) => ({ ...operation, scope: { ...operation.scope } })),
    };
  }

  private writeDeltaToCache(delta: CodexDelta): void {
    const key = scopeKey(delta.scope);
    const prev = this.cloneCache(this.readonlyCache.get(key) ?? emptyCache());
    for (const entity of delta.upserts) {
      prev.entities.set(entity.id, mergeEntity(prev.entities.get(entity.id), entity));
    }
    for (const remove of delta.removes) {
      const existing = prev.entities.get(remove.id);
      if (!existing || existing.version !== remove.version) continue;
      prev.entities.delete(remove.id);
      prev.placements = prev.placements.filter((placement) => placement.entityId !== remove.id);
    }
    for (const placement of delta.placements) {
      const index = prev.placements.findIndex((item) => item.entityId === placement.entityId);
      if (index >= 0) prev.placements[index] = clonePlacement(placement);
      else prev.placements.push(clonePlacement(placement));
    }
    this.readonlyCache.set(key, prev);
  }

  private writeRuntimeToCache(scope: CodexScope, runtime: CodexRuntime): void {
    const key = scopeKey(scope);
    const prev = this.cloneCache(this.readonlyCache.get(key) ?? emptyCache());
    prev.runtime = cloneRuntime(runtime);
    this.readonlyCache.set(key, prev);
  }

  private writeSnapshotToCache(snapshot: CodexSnapshot): void {
    const key = scopeKey(snapshot.scope);
    const prev = this.readonlyCache.get(key) ?? emptyCache();
    const windowKey = coveredWindowKey(snapshot.coveredWindow);
    const previousIds = prev.coveredWindows.get(windowKey) ?? new Set<string>();
    const entities = new Map([...prev.entities].map(([id, entity]) => [id, cloneEntity(entity)]));
    for (const id of previousIds) entities.delete(id);
    for (const entity of snapshot.entities) entities.set(entity.id, cloneEntity(entity));
    const incomingIds = new Set(snapshot.entities.map((entity) => entity.id));
    const placements = prev.placements
      .filter((placement) => !previousIds.has(placement.entityId) && !incomingIds.has(placement.entityId))
      .map(clonePlacement);
    placements.push(...snapshot.placements.map(clonePlacement));
    const coveredWindows = new Map([...prev.coveredWindows].map(([id, ids]) => [id, new Set(ids)]));
    coveredWindows.set(windowKey, incomingIds);
    const requests = prev.requests.clone();
    requests.ingest(snapshot.unresolvedRequests);
    this.readonlyCache.set(key, {
      entities,
      placements,
      coveredWindows,
      runtime: snapshot.runtime ? cloneRuntime(snapshot.runtime) : null,
      requests,
      operations: prev.operations.map((operation) => ({ ...operation, scope: { ...operation.scope } })),
    });
  }
}
