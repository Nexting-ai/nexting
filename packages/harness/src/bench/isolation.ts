import { effectiveBenchAccount, type BenchMode, type BenchTask } from "./tasks.js";
import type { RealBenchAdapterOptions } from "./real-adapter.js";

type Pair = { codexHome: string; claudeConfigDir: string };

// A session is resumable only in the adapter instance and scope that opened it.
export function createBenchIsolation(options: RealBenchAdapterOptions) {
  const scope = (mode: BenchMode, task: BenchTask, workspaceDir: string) => {
    const replicaGroup = task.replica?.group ?? workspaceDir;
    const accountScope = effectiveBenchAccount(task, options.accountScope ?? null);
    const key = JSON.stringify([mode, replicaGroup, accountScope, mode === "fresh" ? task.id : null]);
    return { key, replicaGroup, accountScope };
  };
  return {
    scope,
    homes: new Map<string, Pair>(),
    sessions: new Set<string>(),
  };
}
