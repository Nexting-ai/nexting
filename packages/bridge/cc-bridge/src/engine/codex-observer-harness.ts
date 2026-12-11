import type { EnvelopeCodec } from "../e2e/codec.js";
import {
  parseCodexCapabilities,
  parseCodexDelta,
  parseCodexSnapshot,
  parseObservationOpened,
  parseCodexScope,
  type Clock,
  type CodexOperation,
  type CodexRequest,
  type CodexResourceRef,
  type CodexRuntime,
} from "./codex-observer-contract.js";
import {
  CodexObjectStore,
  type CommandLogEntry,
  type ResourceLedgerEntry,
  type SemanticNode,
} from "./codex-observer-store.js";

export function runObserverFixture(args: {
  events: Array<{ kind: string; payload: unknown }>;
  clock: Clock;
  codec?: EnvelopeCodec;
}): {
  state: unknown;
  renderTree: SemanticNode[];
  commandLog: CommandLogEntry[];
  resourceLedger: ResourceLedgerEntry[];
} {
  const store = new CodexObjectStore(args.clock);
  const resourceLedger: ResourceLedgerEntry[] = [];
  let snapshotApplied = false;
  let legacyWork: SemanticNode | null = null;
  const sessionId = fixtureSessionId(args.events);

  for (const event of args.events) {
    const payload = decodeEvent(event, args.codec, sessionId);
    switch (event.kind) {
      case "codex_capabilities":
        store.applyCapabilities(parseCodexCapabilities(payload));
        break;
      case "codex_observation_opened":
        store.openObservation(parseObservationOpened(payload));
        break;
      case "codex_observation_reset":
        store.resetObservation(parseObservationOpened(payload));
        snapshotApplied = false;
        break;
      case "codex_snapshot": {
        const snapshot = parseCodexSnapshot(payload);
        store.applySnapshot(snapshot);
        snapshotApplied = true;
        legacyWork = null;
        for (const ref of snapshot.resourceRefs) resourceLedger.push(resourceEntry(ref));
        break;
      }
      case "codex_delta":
        store.applyDelta(parseCodexDelta(payload));
        break;
      case "codex_runtime":
        applyRuntimeEvent(store, payload);
        break;
      case "codex_request":
        applyRequestEvent(store, payload);
        break;
      case "codex_resource_ref":
        resourceLedger.push(resourceEntry(payload as CodexResourceRef));
        break;
      case "codex_operation":
        store.applyOperation(payload as CodexOperation);
        break;
      case "codex_observation":
        if (snapshotApplied) break;
        legacyWork = legacyWorkNode(payload);
        break;
      default:
        break;
    }
  }

  const state = store.snapshotState();
  const renderTree = store.renderTree();
  if (legacyWork && !snapshotApplied && !renderTree.some((node) => node.placement === "workingSummary")) {
    renderTree.push(legacyWork);
  }
  return {
    state,
    renderTree,
    commandLog: state.commandLog,
    resourceLedger: [...state.resourceLedger, ...resourceLedger],
  };
}

function fixtureSessionId(events: Array<{ payload: unknown }>): string {
  for (const event of events) {
    const threadId = threadIdFrom(event.payload);
    if (threadId) return threadId;
  }
  return "s1";
}

function threadIdFrom(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const fromScope = threadIdFromScope(record.scope) ?? threadIdFromScope(record.sourceScope);
  if (fromScope) return fromScope;
  return typeof record.threadId === "string" && record.threadId.length > 0 ? record.threadId : null;
}

function threadIdFromScope(scope: unknown): string | null {
  if (!scope || typeof scope !== "object") return null;
  const threadId = (scope as { threadId?: unknown }).threadId;
  return typeof threadId === "string" && threadId.length > 0 ? threadId : null;
}

function decodeEvent(
  event: { kind: string; payload: unknown },
  codec: EnvelopeCodec | undefined,
  sessionId: string,
): unknown {
  const payload = structuredClone(event.payload);
  if (!codec) return payload;
  const opened = codec.decryptOutbound(
    codec.encryptOutbound({
      type: "cc_event",
      sessionId,
      kind: event.kind,
      payload,
      e2ePeerRevision: 0,
    }),
  );
  if (!opened || typeof opened !== "object") return payload;
  const decoded = (opened as { payload?: unknown }).payload;
  return decoded === undefined ? payload : decoded;
}

function applyRuntimeEvent(store: CodexObjectStore, payload: unknown): void {
  if (!payload || typeof payload !== "object") return;
  const record = payload as Record<string, unknown>;
  const observationId = typeof record.observationId === "string" ? record.observationId : "";
  const projectionEpoch = typeof record.projectionEpoch === "string" ? record.projectionEpoch : "";
  const runtimeScope = record.scope !== undefined ? parseCodexScope(record.scope) : undefined;
  store.applyRuntime(record as CodexRuntime, observationId, projectionEpoch, runtimeScope);
}

function applyRequestEvent(store: CodexObjectStore, payload: unknown): void {
  if (!payload || typeof payload !== "object") return;
  const record = payload as Record<string, unknown>;
  store.applyRequest(record as CodexRequest, parseCodexScope(record.scope));
}

function resourceEntry(ref: CodexResourceRef): ResourceLedgerEntry {
  return {
    kind: "resource-read",
    resourceId: ref.resourceId,
    scopeThreadId: ref.sourceScope.threadId,
  };
}

function legacyWorkNode(payload: unknown): SemanticNode {
  const status = payload && typeof payload === "object" && typeof (payload as { status?: unknown }).status === "string"
    ? (payload as { status: string }).status
    : "unknown";
  return {
    type: "codex_observation",
    key: "workingSummary",
    orderKey: "workingSummary",
    placement: "workingSummary",
    status: status === "running" ? "working" : status,
    enabledActions: [],
  };
}
