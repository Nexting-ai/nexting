import { createHash } from "node:crypto";

export const CODEX_OBSERVER_CONTRACT_VERSION = "codex-observer-contract/1" as const;
export const CODEX_OBSERVER_EVENT_KINDS = [
  "codex_capabilities",
  "codex_observation_opened",
  "codex_observation_reset",
  "codex_snapshot",
  "codex_delta",
  "codex_runtime",
  "codex_request",
  "codex_resource_ref",
  "codex_operation",
] as const;
export type CodexObserverEventKind = (typeof CODEX_OBSERVER_EVENT_KINDS)[number];
export type CodexRuntimeKind = "desktop" | "managed" | "cli";
export type CodexSourceKind = CodexRuntimeKind | "history";
export type CodexLeaseEvidence =
  | "native-snapshot"
  | "native-event"
  | "same-owner-check";
export type CodexScope = {
  nextingAccountId: string;
  sourceDeviceId: string;
  engine: "codex";
  codexAccountBinding: string;
  runtimeKind: CodexRuntimeKind;
  threadId: string;
};
export type CodexCapabilityFlags = {
  read: boolean;
  observe: boolean;
  action: boolean;
  unavailableReason?: string;
};
export type CodexCapabilities = {
  contractVersion: typeof CODEX_OBSERVER_CONTRACT_VERSION;
  sourceKind: CodexSourceKind;
  sourceVersion: string;
  adapterVersion: string;
  capabilities: Record<string, CodexCapabilityFlags>;
};
export type CodexWindowRef = {
  windowId: string;
  startCursor?: string;
  endCursor?: string;
};
export type ObservationOpened = {
  observationId: string;
  scope: CodexScope;
  window: CodexWindowRef;
  bridgeConnectionEpoch: number;
  projectionEpoch: string;
  streamEpoch: string;
  lease: { ttlMs: number; evidence: CodexLeaseEvidence };
};
export type CodexRuntime = {
  threadId: string;
  turnId?: string;
  ownerId?: string;
  ownerGeneration: string;
  status: "running" | "waiting" | "completed" | "interrupted" | "failed" | "idle" | "unknown";
  evidence: CodexLeaseEvidence;
  leaseExpiresAtMs: number;
};
export type CodexNativePlacement =
  | "transcript"
  | "workingSummary"
  | "composer"
  | "approval"
  | "question"
  | "plan"
  | "diff"
  | "dedicatedPanel"
  | "hidden"
  | "unknownPlaceholder";
export type CodexEntity = {
  id: string;
  kind: string;
  version: string;
  turnId?: string;
  placement: CodexNativePlacement;
  publicFields: Record<string, unknown>;
  parentId?: string;
  childId?: string;
};
export type CodexPlacement = {
  entityId: string;
  orderKey: string;
  placement: CodexNativePlacement;
};
export type CodexRequest = {
  requestId: string;
  namespace: string;
  ownerEntityId?: string;
  blocking: boolean;
  questions?: unknown[];
  availableDecisions?: unknown[];
  resolved?: { evidence: string };
};
export type CodexResourceRef = {
  resourceId: string;
  sourceScope: CodexScope;
  kind: string;
  mime?: string;
  version: string;
  status: string;
  capabilities: CodexCapabilityFlags;
  relatedItemId?: string;
  relatedTurnId?: string;
};
export type CodexSnapshot = {
  scope: CodexScope;
  windowId: string;
  projectionEpoch: string;
  revision: number;
  coveredWindow: { start: string; end: string };
  entities: CodexEntity[];
  placements: CodexPlacement[];
  runtime: CodexRuntime | null;
  unresolvedRequests: CodexRequest[];
  resourceRefs: CodexResourceRef[];
};
export type CodexDelta = {
  scope: CodexScope;
  windowId: string;
  projectionEpoch: string;
  baseRevision: number;
  revision: number;
  upserts: CodexEntity[];
  removes: Array<{ id: string; version: string }>;
  placements: CodexPlacement[];
};
export type CodexOperation = {
  operationId: string;
  scope: CodexScope;
  action: string;
  capturedTurnId?: string;
  capturedOwnerId?: string;
  requestId?: string;
  resourceId?: string;
  preconditionVersion?: string;
  payloadDigest: string;
};
export type Clock = { now(): number };

function reqString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`missing ${field}`);
  return value;
}
function reqBool(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${field} must be boolean`);
  return value;
}
function reqRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`missing ${field}`);
  return value as Record<string, unknown>;
}
export function parseCodexScope(value: unknown): CodexScope {
  const o = reqRecord(value, "scope");
  const runtimeKind = reqString(o.runtimeKind, "runtimeKind");
  if (runtimeKind !== "desktop" && runtimeKind !== "managed" && runtimeKind !== "cli") {
    throw new Error("runtimeKind");
  }
  if (o.engine !== "codex") throw new Error("engine");
  return {
    nextingAccountId: reqString(o.nextingAccountId, "nextingAccountId"),
    sourceDeviceId: reqString(o.sourceDeviceId, "sourceDeviceId"),
    engine: "codex",
    codexAccountBinding: reqString(o.codexAccountBinding, "codexAccountBinding"),
    runtimeKind,
    threadId: reqString(o.threadId, "threadId"),
  };
}
export function parseCodexCapabilities(value: unknown): CodexCapabilities {
  const o = reqRecord(value, "capabilities");
  if (o.contractVersion !== CODEX_OBSERVER_CONTRACT_VERSION) throw new Error("contractVersion");
  const sourceKind = reqString(o.sourceKind, "sourceKind");
  if (!["desktop", "managed", "cli", "history"].includes(sourceKind)) throw new Error("sourceKind");
  const capabilities: Record<string, CodexCapabilityFlags> = {};
  for (const [id, raw] of Object.entries(reqRecord(o.capabilities, "capabilities"))) {
    const flags = reqRecord(raw, id);
    capabilities[id] = {
      read: reqBool(flags.read, `${id}.read`),
      observe: reqBool(flags.observe, `${id}.observe`),
      action: reqBool(flags.action, `${id}.action`),
      ...(typeof flags.unavailableReason === "string"
        ? { unavailableReason: flags.unavailableReason }
        : {}),
    };
  }
  return {
    contractVersion: CODEX_OBSERVER_CONTRACT_VERSION,
    sourceKind: sourceKind as CodexSourceKind,
    sourceVersion: reqString(o.sourceVersion, "sourceVersion"),
    adapterVersion: reqString(o.adapterVersion, "adapterVersion"),
    capabilities,
  };
}
export function parseObservationOpened(value: unknown): ObservationOpened {
  const o = reqRecord(value, "observationOpened");
  const lease = reqRecord(o.lease, "lease");
  const evidence = reqString(lease.evidence, "lease.evidence");
  if (
    evidence !== "native-snapshot" &&
    evidence !== "native-event" &&
    evidence !== "same-owner-check"
  ) {
    throw new Error("lease.evidence");
  }
  const window = reqRecord(o.window, "window");
  return {
    observationId: reqString(o.observationId, "observationId"),
    scope: parseCodexScope(o.scope),
    window: {
      windowId: reqString(window.windowId, "windowId"),
      ...(typeof window.startCursor === "string" ? { startCursor: window.startCursor } : {}),
      ...(typeof window.endCursor === "string" ? { endCursor: window.endCursor } : {}),
    },
    bridgeConnectionEpoch: typeof o.bridgeConnectionEpoch === "number" ? o.bridgeConnectionEpoch : (() => { throw new Error("bridgeConnectionEpoch"); })(),
    projectionEpoch: reqString(o.projectionEpoch, "projectionEpoch"),
    streamEpoch: reqString(o.streamEpoch, "streamEpoch"),
    lease: { ttlMs: typeof lease.ttlMs === "number" ? lease.ttlMs : (() => { throw new Error("ttlMs"); })(), evidence },
  };
}
export function parseCodexEntity(value: unknown): CodexEntity {
  const o = reqRecord(value, "entity");
  return {
    id: reqString(o.id, "id"),
    kind: reqString(o.kind, "kind"),
    version: reqString(o.version, "version"),
    placement: reqString(o.placement, "placement") as CodexNativePlacement,
    publicFields: reqRecord(o.publicFields, "publicFields"),
    ...(typeof o.turnId === "string" ? { turnId: o.turnId } : {}),
    ...(typeof o.parentId === "string" ? { parentId: o.parentId } : {}),
    ...(typeof o.childId === "string" ? { childId: o.childId } : {}),
  };
}
export function parseCodexSnapshot(value: unknown): CodexSnapshot {
  const o = reqRecord(value, "snapshot");
  const covered = reqRecord(o.coveredWindow, "coveredWindow");
  return {
    scope: parseCodexScope(o.scope),
    windowId: reqString(o.windowId, "windowId"),
    projectionEpoch: reqString(o.projectionEpoch, "projectionEpoch"),
    revision: typeof o.revision === "number" ? o.revision : (() => { throw new Error("revision"); })(),
    coveredWindow: { start: reqString(covered.start, "start"), end: reqString(covered.end, "end") },
    entities: Array.isArray(o.entities) ? o.entities.map(parseCodexEntity) : (() => { throw new Error("entities"); })(),
    placements: Array.isArray(o.placements) ? o.placements.map((p) => {
      const r = reqRecord(p, "placement");
      return {
        entityId: reqString(r.entityId, "entityId"),
        orderKey: reqString(r.orderKey, "orderKey"),
        placement: reqString(r.placement, "placement") as CodexNativePlacement,
      };
    }) : [],
    runtime: o.runtime == null ? null : (o.runtime as CodexRuntime),
    unresolvedRequests: Array.isArray(o.unresolvedRequests) ? (o.unresolvedRequests as CodexRequest[]) : [],
    resourceRefs: Array.isArray(o.resourceRefs) ? (o.resourceRefs as CodexResourceRef[]) : [],
  };
}
export function parseCodexDelta(value: unknown): CodexDelta {
  const o = reqRecord(value, "delta");
  return {
    scope: parseCodexScope(o.scope),
    windowId: reqString(o.windowId, "windowId"),
    projectionEpoch: reqString(o.projectionEpoch, "projectionEpoch"),
    baseRevision: typeof o.baseRevision === "number" ? o.baseRevision : (() => { throw new Error("baseRevision"); })(),
    revision: typeof o.revision === "number" ? o.revision : (() => { throw new Error("revision"); })(),
    upserts: Array.isArray(o.upserts) ? o.upserts.map(parseCodexEntity) : [],
    removes: Array.isArray(o.removes) ? o.removes.map((r) => {
      const rec = reqRecord(r, "remove");
      return { id: reqString(rec.id, "id"), version: reqString(rec.version, "version") };
    }) : [],
    placements: Array.isArray(o.placements) ? o.placements.map((p) => {
      const r = reqRecord(p, "placement");
      return {
        entityId: reqString(r.entityId, "entityId"),
        orderKey: reqString(r.orderKey, "orderKey"),
        placement: reqString(r.placement, "placement") as CodexNativePlacement,
      };
    }) : [],
  };
}
export function scopesEqual(a: CodexScope, b: CodexScope): boolean {
  return (
    a.nextingAccountId === b.nextingAccountId &&
    a.sourceDeviceId === b.sourceDeviceId &&
    a.engine === b.engine &&
    a.codexAccountBinding === b.codexAccountBinding &&
    a.runtimeKind === b.runtimeKind &&
    a.threadId === b.threadId
  );
}
export function payloadDigest(payload: unknown): string {
  return createHash("sha256").update(stableJson(payload)).digest("hex");
}
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}
