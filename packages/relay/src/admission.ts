// Admission limits for one relay process. Self-hosting keeps the numbers this
// service always had (one owner, one computer). A hosted relay serves many
// computers, so it adds unauthenticated budgets, a per-computer socket cap and
// process totals. Hosted values here are defaults only; an operator overrides
// them through environment variables, never by editing code.

export type AdmissionLimits = {
  /** Every request and upgrade, per client source and minute. */
  requestsPerMinutePerSource: number;
  /** Requests without a valid credential (challenge, registration, pairing
   * code redemption, failed authentication), per source and minute. */
  unauthenticatedPerMinutePerSource: number;
  /** Open WebSockets in this process. */
  sockets: number;
  /** Open WebSockets of one computer (its bridges and phones). */
  socketsPerTenant: number;
  /** WebSockets that have not authenticated yet, process wide and per source. */
  preAuthSockets: number;
  preAuthSocketsPerSource: number;
  /** Node `http.maxConnections`. */
  httpConnections: number;
  /** Unredeemed pairing codes per computer and in the process. */
  invitationsPerTenant: number;
  invitationsTotal: number;
  /** Pairing codes one computer may create per minute. */
  invitationsPerTenantPerMinute: number;
  /** Concurrent attachment uploads, process wide and per computer. */
  uploads: number;
  uploadsPerTenant: number;
  /** Hosted only: new computers per minute (process wide). */
  registrationsPerMinute: number;
  /** Hosted only: outstanding identity challenges (each lives 10 seconds). */
  challengesOutstanding: number;
  /** Hosted only: attachment bytes across all computers. */
  mediaTotalBytesAllTenants: number;
};

export const SELF_HOST_LIMITS: Readonly<AdmissionLimits> = Object.freeze({
  requestsPerMinutePerSource: 600,
  unauthenticatedPerMinutePerSource: Number.POSITIVE_INFINITY,
  sockets: 96,
  socketsPerTenant: Number.POSITIVE_INFINITY,
  preAuthSockets: Number.POSITIVE_INFINITY,
  preAuthSocketsPerSource: Number.POSITIVE_INFINITY,
  httpConnections: 256,
  invitationsPerTenant: 32,
  invitationsTotal: 32,
  invitationsPerTenantPerMinute: Number.POSITIVE_INFINITY,
  uploads: 4,
  uploadsPerTenant: 4,
  registrationsPerMinute: 0,
  challengesOutstanding: 0,
  mediaTotalBytesAllTenants: Number.POSITIVE_INFINITY,
});

/** Orca's proven orders of magnitude for unauthenticated traffic (4 per
 * source, 45 pre-auth sockets, 30 per minute); the rest scales today's
 * single-computer numbers. Real values belong in the private deployment. */
export const HOSTED_DEFAULT_LIMITS: Readonly<AdmissionLimits> = Object.freeze({
  requestsPerMinutePerSource: 600,
  unauthenticatedPerMinutePerSource: 30,
  sockets: 2000,
  socketsPerTenant: 64,
  preAuthSockets: 45,
  preAuthSocketsPerSource: 4,
  httpConnections: 4096,
  invitationsPerTenant: 32,
  invitationsTotal: 4096,
  invitationsPerTenantPerMinute: 30,
  uploads: 32,
  uploadsPerTenant: 4,
  registrationsPerMinute: 60,
  challengesOutstanding: 1024,
  mediaTotalBytesAllTenants: 8 * 1024 * 1024 * 1024,
});

const ENV_NAMES: Record<keyof AdmissionLimits, string> = {
  requestsPerMinutePerSource: "NAC_LIMIT_REQUESTS_PER_MINUTE_PER_SOURCE",
  unauthenticatedPerMinutePerSource: "NAC_LIMIT_UNAUTHENTICATED_PER_MINUTE_PER_SOURCE",
  sockets: "NAC_LIMIT_SOCKETS",
  socketsPerTenant: "NAC_LIMIT_SOCKETS_PER_COMPUTER",
  preAuthSockets: "NAC_LIMIT_PRE_AUTH_SOCKETS",
  preAuthSocketsPerSource: "NAC_LIMIT_PRE_AUTH_SOCKETS_PER_SOURCE",
  httpConnections: "NAC_LIMIT_HTTP_CONNECTIONS",
  invitationsPerTenant: "NAC_LIMIT_INVITATIONS_PER_COMPUTER",
  invitationsTotal: "NAC_LIMIT_INVITATIONS",
  invitationsPerTenantPerMinute: "NAC_LIMIT_INVITATIONS_PER_COMPUTER_PER_MINUTE",
  uploads: "NAC_LIMIT_UPLOADS",
  uploadsPerTenant: "NAC_LIMIT_UPLOADS_PER_COMPUTER",
  registrationsPerMinute: "NAC_LIMIT_REGISTRATIONS_PER_MINUTE",
  challengesOutstanding: "NAC_LIMIT_CHALLENGES",
  mediaTotalBytesAllTenants: "NAC_LIMIT_MEDIA_TOTAL_BYTES",
};
export const ADMISSION_ENV_NAMES: Readonly<Record<keyof AdmissionLimits, string>> = ENV_NAMES;

export function hostedLimitsFromEnv(env: NodeJS.ProcessEnv = process.env, base: Readonly<AdmissionLimits> = HOSTED_DEFAULT_LIMITS): AdmissionLimits {
  const limits = { ...base };
  for (const [key, name] of Object.entries(ENV_NAMES) as [keyof AdmissionLimits, string][]) {
    const raw = env[name];
    if (raw === undefined || raw === "") continue;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid_${name.toLowerCase()}`);
    limits[key] = value;
  }
  return limits;
}

/** Fixed one-minute windows per key, bounded in memory. */
export class MinuteBudget {
  private readonly windows = new Map<string, { count: number; expires: number }>();
  constructor(private readonly maxKeys = 4096) {}
  private window(key: string, now: number): { count: number; expires: number } {
    let entry = this.windows.get(key);
    if (!entry || entry.expires <= now) {
      entry = { count: 0, expires: now + 60_000 };
      this.windows.delete(key);
      if (this.windows.size >= this.maxKeys) this.windows.delete(this.windows.keys().next().value!);
      this.windows.set(key, entry);
    }
    return entry;
  }
  /** Counts one event; false when it exceeds `limit`. */
  take(key: string, limit: number, now = Date.now()): boolean { return ++this.window(key, now).count <= limit; }
  /** True while another event would still be admitted. */
  available(key: string, limit: number, now = Date.now()): boolean { return this.window(key, now).count < limit; }
}
