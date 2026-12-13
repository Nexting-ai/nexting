import type { SchedulerEngineId } from "../portable/engines.js";

/** Readers never pass conversation text, tool arguments or provider configuration to the observer. */
export type Observation = {
  sessionId: string;
  parentSessionId?: string;
  lastActivityAt: number;
  state: "working" | "idle" | "waiting_user" | "closed" | "unknown";
  evidence: "turn" | "record" | "runtime";
  workspaceDir?: string;
  model?: string;
  contextTokens?: number;
  stale?: true;
};

export type ObservationSource = {
  sessions: Observation[];
  issue?: "not_found" | "unreadable" | "unsupported" | "partial";
  truncated?: boolean;
};

export type ObserveOptions = {
  home: string;
  env: NodeJS.ProcessEnv;
  now: number;
  /** Maximum records returned per engine. */
  limit: number;
  exclude?: (item: Observation) => boolean;
};

export type EngineObservation = ObservationSource & {
  engine: SchedulerEngineId;
  /** Counts before active-only filtering, including sessions with unknown state. */
  counts?: Record<Observation["state"], number>;
};
