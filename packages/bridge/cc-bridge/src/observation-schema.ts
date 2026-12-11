/** Local diagnostic wire contract. No free text, URLs, session/account IDs or keys. */
import { isStoredEvidenceEvent, type ConnectionEvidence } from "./connection-evidence.js";
import type { NetworkBudgetSnapshot } from "./network-resource-budget.js";
export const OBSERVATION_ENGINES = ["claude", "codex", "cursor", "grok", "kimi"] as const;
export type ObservationEngine = typeof OBSERVATION_ENGINES[number];
export const OBSERVATION_LAYERS = ["process", "local", "transport", "authentication", "e2e", "catalog", "service"] as const;
export type ObservationLayer = typeof OBSERVATION_LAYERS[number];
export const OBSERVATION_STATES = ["unknown", "not_supported", "not_applicable", "starting", "ready", "blocked", "failed", "stopped"] as const;
export type ObservationState = typeof OBSERVATION_STATES[number];
export const OBSERVATION_CODES = ["UNKNOWN", "STARTING", "STOPPED", "TRANSPORT_OPEN", "TRANSPORT_CLOSED", "DIAL_FAILED", "AUTH_REJECTED", "POLICY_PENDING", "POLICY_READY", "E2E_PENDING", "E2E_READY", "E2E_TIMEOUT", "HTTP_BUDGET_EXHAUSTED", "E2E_FAILED", "STORAGE_FAILED", "CATALOG_PENDING", "CATALOG_READY", "LOCAL_READY", "LOCAL_UNAVAILABLE", "CLI_MISSING", "LOGIN_REQUIRED", "QUEUE_LIMIT", "RUNTIME_EXIT", "RETRY_SCHEDULED", "RETRY_STARTED", "RETRY_CANCELED", "SERVICE_READY"] as const;
export type ObservationCode = typeof OBSERVATION_CODES[number];
export const OBSERVATION_STEPS = ["policy", "device_key", "catalog", "peer_directory", "generation", "reload_committed", "rotate", "wrap_keys", "commit", "snapshot_send", "local_initialize"] as const;
export type ObservationStep = typeof OBSERVATION_STEPS[number];
export const OBSERVATION_PHASES = ["readiness", "key_sync", "snapshot", "local"] as const;
export type ObservationPhase = typeof OBSERVATION_PHASES[number];
export type LayerObservation = { state: ObservationState; code: ObservationCode; changedAt: number; lastHealthyAt: number | null };
export type PhaseObservation = {
  operation: number; attempt: number; generation: number | null; step: ObservationStep;
  status: "running" | "ready" | "failed"; startedAt: number; elapsedMs: number;
  noProgressMs: number; timeoutMs: number | null; total: number | null;
  completed: number | null; added: number; visited: number; pending: boolean | null;
  consecutiveNoProgress: number; code: ObservationCode;
  progressBasis: "durable" | "attempt" | "unknown";
};
export type ObservationEvent = { sequence: number; at: number; layer: ObservationLayer; state: ObservationState; code: ObservationCode; connection: number; operation: number };
export type RetryObservation = { attempt: number; nextAt: number | null; code: ObservationCode };
export type BridgeObservation = {
  schemaVersion: 1; engine: ObservationEngine; pid: number; runId: string; version: string | null;
  startedAt: number; observedAt: number; sequence: number; connection: number;
  layers: Record<ObservationLayer, LayerObservation>;
  phases: Record<ObservationPhase, PhaseObservation | null>;
  retries: Record<"transport" | "e2e" | "local", RetryObservation>;
  lifecycle: { closeOrigin: "local" | "remote" | "unknown"; closeCode: number | null; restartInitiator: "unknown" };
  queues: { inbound: number | null; outbound: number | null };
  receipts: { policy: boolean | null; catalog: boolean | null };
  connections: ConnectionEvidence[];
  resources: NetworkBudgetSnapshot | null;
  resourceSupport: "supported" | "not_supported" | "unknown";
  events: ObservationEvent[]; droppedEvents: number; persistenceFailures: number;
};

// Project fields at the trust boundary. Unknown fields never enter exports,
// including nested objects loaded from an older or tampered diagnostic file.
type Decoder<T> = (value: unknown) => T;
function object<T>(fields: { [K in keyof T]: Decoder<T[K]> }): Decoder<T> {
  return value => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_observation");
    const input = value as Record<string, unknown>;
    const result = {} as T;
    for (const key of Object.keys(fields) as (keyof T)[]) result[key] = fields[key](input[String(key)]);
    return result;
  };
}
const number: Decoder<number> = value => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("invalid_observation");
  return value;
};
const nullable = <T>(decode: Decoder<T>): Decoder<T | null> => value => value === null ? null : decode(value);
const choice = <T extends string | number>(values: readonly T[]): Decoder<T> => value => {
  if (!values.includes(value as T)) throw new Error("invalid_observation");
  return value as T;
};
const boolean: Decoder<boolean> = value => {
  if (typeof value !== "boolean") throw new Error("invalid_observation");
  return value;
};
const uuid: Decoder<string> = value => {
  if (typeof value !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)) throw new Error("invalid_observation");
  return value;
};
const version: Decoder<string> = value => {
  if (typeof value !== "string" || !/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[a-z]+\.\d{1,6})?$/.test(value)) throw new Error("invalid_observation");
  return value;
};
const state = choice(OBSERVATION_STATES), code = choice(OBSERVATION_CODES), layer = choice(OBSERVATION_LAYERS);
const layerDecoder = object<LayerObservation>({ state, code, changedAt: number, lastHealthyAt: nullable(number) });
const phaseDecoder = object<PhaseObservation>({
  operation: number, attempt: number, generation: nullable(number), step: choice(OBSERVATION_STEPS),
  status: choice(["running", "ready", "failed"]), startedAt: number, elapsedMs: number,
  noProgressMs: number, timeoutMs: nullable(number), total: nullable(number), completed: nullable(number),
  added: number, visited: number, pending: nullable(boolean), consecutiveNoProgress: number, code,
  progressBasis: choice(["durable", "attempt", "unknown"]),
});
const eventDecoder = object<ObservationEvent>({ sequence: number, at: number, layer, state, code, connection: number, operation: number });
const resourceDecoder: Decoder<NetworkBudgetSnapshot> = object({
  observedAt: number,
  runId: nullable(uuid),
  banks: value => {
    if (!Array.isArray(value) || value.length > 7) throw new Error("invalid_observation");
    return value.map(object<NetworkBudgetSnapshot["banks"][number]>({
      kind: choice(["controlSocket", "dataSocket", "controlDial", "dataDial", "controlHttp", "dataHttp", "scan"]), capacity: number, localLimit: nullable(number), occupied: number, unknown: number,
      slots: value => {
        if (!Array.isArray(value) || value.length > 12) throw new Error("invalid_observation");
        return value.map(object({ index: number, state: choice(["free", "held", "cooldown", "unknown"]), pid: nullable(number), runId: nullable(uuid), alive: nullable(boolean), heldMs: nullable(number), cooldownMs: nullable(number) }));
      },
    }));
  },
  lastDenial: nullable(object({ kind: choice(["controlSocket", "dataSocket", "controlDial", "dataDial", "controlHttp", "dataHttp", "scan"]), at: number, reason: choice(["capacity_or_unknown_owner", "staging_limit_or_io", "closed"]) })),
  releases: nullable(object({ completed: number, canceled: number, deadline: number, error: number, closed: number, unknown: number })),
});
const observationDecoder = object<BridgeObservation>({
  schemaVersion: choice([1]), engine: choice(OBSERVATION_ENGINES), pid: number, runId: uuid,
  version: nullable(version), startedAt: number, observedAt: number, sequence: number, connection: number,
  layers: object<Record<ObservationLayer, LayerObservation>>({ process: layerDecoder, local: layerDecoder, transport: layerDecoder, authentication: layerDecoder, e2e: layerDecoder, catalog: layerDecoder, service: layerDecoder }),
  phases: object({ readiness: nullable(phaseDecoder), key_sync: nullable(phaseDecoder), snapshot: nullable(phaseDecoder), local: nullable(phaseDecoder) }),
  retries: object({ transport: object({ attempt: number, nextAt: nullable(number), code }), e2e: object({ attempt: number, nextAt: nullable(number), code }), local: object({ attempt: number, nextAt: nullable(number), code }) }),
  lifecycle: object({ closeOrigin: choice(["local", "remote", "unknown"]), closeCode: nullable(number), restartInitiator: choice(["unknown"]) }),
  queues: object({ inbound: nullable(number), outbound: nullable(number) }),
  receipts: object({ policy: nullable(boolean), catalog: nullable(boolean) }),
  resourceSupport: choice(["supported", "not_supported", "unknown"]), resources: nullable(resourceDecoder),
  connections: value => {
    if (!Array.isArray(value) || value.length > 16 || !value.every(isStoredEvidenceEvent)) throw new Error("invalid_observation");
    // The evidence decoder rejects additional fields, including nested payloads.
    return value.map(event => ({ ...event, ...(event.version ? { version: observationVersion(event.version) ?? "unknown" } : {}) }));
  },
  events: value => {
    if (!Array.isArray(value) || value.length > 64) throw new Error("invalid_observation");
    return value.map(eventDecoder);
  },
  droppedEvents: number, persistenceFailures: number,
});
export function decodeBridgeObservation(value: unknown): BridgeObservation | null {
  try { return observationDecoder(value); } catch { return null; }
}
export function observationVersion(value: unknown): string | null {
  try { return version(value); } catch { return null; }
}
