import { readBridgeObservations, type ObservationRead } from "./bridge-observation.js";
import { readNetworkBudget } from "./network-resource-budget.js";
import { OBSERVATION_ENGINES, OBSERVATION_LAYERS, type ObservationEngine } from "./observation-schema.js";

export type ObservationIssue = { engine: ObservationEngine; pid: number | null; layer: string; code: string };

/** Health is deliberately stricter than socket reachability. A missing, stale,
 * unreadable or unsupported dimension cannot produce an all-green result. */
export function summarizeBridgeObservations(reports: ObservationRead[], required: readonly ObservationEngine[]) {
  const issues: ObservationIssue[] = [];
  for (const engine of required) {
    const report = reports.find(item => item.engine === engine);
    const current = report?.observations.filter(item => item.process !== "exited" && item.snapshot.layers.process.state !== "stopped") ?? [];
    if (!current.length) { issues.push({ engine, pid: null, layer: "process", code: "OBSERVATION_MISSING_OR_EXITED" }); continue; }
    if (report?.truncated || report?.rejected) issues.push({ engine, pid: null, layer: "process", code: "OBSERVATION_INCOMPLETE" });
    for (const item of current) {
      const { snapshot, freshness, process } = item, pid = snapshot.pid;
      if (snapshot.receipts.policy === false) issues.push({ engine, pid, layer: "authentication", code: "CLOUD_POLICY_PENDING" });
      if (snapshot.receipts.catalog === false) issues.push({ engine, pid, layer: "catalog", code: "CLOUD_CATALOG_PENDING" });
      if (freshness !== "fresh" || process === "unknown") issues.push({ engine, pid, layer: "process", code: "OBSERVATION_STALE_OR_UNKNOWN" });
      for (const layer of OBSERVATION_LAYERS) {
        const value = snapshot.layers[layer];
        if (value.state !== "ready" && value.state !== "not_applicable") issues.push({ engine, pid, layer, code: value.code === "UNKNOWN" ? `OBSERVATION_${value.state.toUpperCase()}` : value.code });
      }
      for (const [phase, value] of Object.entries(snapshot.phases)) {
        if (value?.status === "failed" || value?.status === "running" && value.timeoutMs !== null && value.elapsedMs > value.timeoutMs) {
          issues.push({ engine, pid, layer: phase, code: value.status === "failed" ? value.code : "PHASE_OVER_BUDGET" });
        }
      }
    }
  }
  return { healthy: issues.length === 0, issues };
}

export async function buildObservationReport(options: {
  engines?: readonly ObservationEngine[]; required?: readonly ObservationEngine[];
  directory?: string; budgetDirectory?: string; now?: number;
} = {}) {
  const engines = options.engines ?? OBSERVATION_ENGINES;
  const reports = await Promise.all(engines.map(engine => readBridgeObservations(engine, options)));
  const network = await readNetworkBudget({ directory: options.budgetDirectory });
  return {
    schemaVersion: 1 as const, generatedAt: options.now ?? Date.now(),
    ...summarizeBridgeObservations(reports, options.required ?? engines),
    engines: reports, network,
  };
}
