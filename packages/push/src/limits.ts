/** Defaults follow the push gateway Orca runs in production (PUSH_LIMITS).
 * A deployment overrides any of them with NEXTING_PUSH_LIMIT_<NAME>, for
 * example NEXTING_PUSH_LIMIT_EVENTS_PER_WINDOW=100. Real values used by a
 * hosted deployment belong in its private environment, not in this file. */
export const DEFAULT_LIMITS = {
  /** POST /v1/send: notifications per computer, per kind, per window. */
  eventsPerWindow: 300,
  eventWindowMs: 15 * 60 * 1000,
  devicesPerComputer: 64,
  registrationIdsPerSend: 20,
  challengeTtlMs: 10_000,
  sessionTtlMs: 24 * 60 * 60 * 1000,
  unauthenticatedPerMinutePerIp: 30,
  authenticatedPerMinutePerIp: 6_000,
  authenticatedPerMinutePerComputer: 600,
  maxBodyBytes: 16 * 1024,
  /** APNs keeps an undelivered alert this long. */
  doneTtlSeconds: 15 * 60,
  approvalTtlSeconds: 60 * 60,
} as const;

export type PushLimits = { -readonly [K in keyof typeof DEFAULT_LIMITS]: number };

const envName = (key: string): string => "NEXTING_PUSH_LIMIT_" + key.replace(/[A-Z]/g, c => "_" + c).toUpperCase();

export function readLimits(env: NodeJS.ProcessEnv = process.env): PushLimits {
  const limits: PushLimits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof PushLimits)[]) {
    const raw = env[envName(key)];
    if (raw === undefined || raw === "") continue;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${envName(key)} must be a positive integer`);
    limits[key] = value;
  }
  return limits;
}

export const limitEnvironmentNames = (): string[] => Object.keys(DEFAULT_LIMITS).map(envName);
