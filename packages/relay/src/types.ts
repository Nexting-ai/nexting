// These desktop programs expose the ACP protocol over their own standard I/O.
export const ACP_ENGINES = ["opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity"] as const;
export type AcpEngine = typeof ACP_ENGINES[number];
export const SCHEDULER_CHANNEL = "scheduler" as const;
export type SchedulerChannel = typeof SCHEDULER_CHANNEL;
export function isAcpEngine(value: unknown): value is AcpEngine {
  return typeof value === "string" && ACP_ENGINES.some(engine => engine === value);
}
export function isSchedulerChannel(value: unknown): value is SchedulerChannel {
  return value === SCHEDULER_CHANNEL;
}
export function usesAgentChannel(value: unknown): boolean {
  return value === "grok" || isSchedulerChannel(value) || isAcpEngine(value);
}
export const DEFAULT_ENGINES = ["cc", "codex", "cursor", "grok"] as const;
export const ENGINES = [...DEFAULT_ENGINES, ...ACP_ENGINES, SCHEDULER_CHANNEL] as const;
export function agentEngineMap<T>(make: (engine: AcpEngine) => T): Record<AcpEngine, T> {
  return Object.fromEntries(ACP_ENGINES.map(engine => [engine, make(engine)])) as Record<AcpEngine, T>;
}
export type Engine = typeof ENGINES[number];
export type Json = Record<string, unknown>;
export type Role = "admin" | "bridge" | "web";

export type Credential = {
  id: string;
  deviceId: string;
  role: Role;
  tokenHash: string;
  label: string;
  bridges: Partial<Record<Engine, string>>;
  revokedAt?: number;
};
export type DeviceKey = { deviceId: string; publicKey: string; label: string };
export type SessionKeys = {
  bridgeId: string;
  sessionId: string;
  revisions: Record<string, { peerRevision: number; keys: Record<string, string> }>;
};
export type ServiceState = {
  version: 1;
  accountScope: string;
  credentials: Credential[];
  peerRevisions: Record<Engine, number>;
  mediaRevokedAt: Record<Engine, number>;
  deviceKeys: Record<Engine, Record<string, DeviceKey>>;
  sessionKeys: Record<Engine, Record<string, SessionKeys>>;
  operations: Record<string, Record<string, number>>;
};
export type BridgeBundle = {
  engine: Engine;
  token: string;
  bridgeId: string;
  accountDeviceId: string;
};
export type WebBundle = {
  version: 1;
  accountScope: string;
  serverUrl: string;
  token: string;
  deviceId: string;
  bridges: Partial<Record<Engine, string>>;
};
export type OwnerBundle = {
  version: 1;
  serverUrl: string;
  accountScope: string;
  adminToken: string;
  bridges: Record<Engine, BridgeBundle>;
  web: WebBundle;
};
export function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function isEngine(value: unknown): value is Engine {
  return typeof value === "string" && (ENGINES as readonly string[]).includes(value);
}
export function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,255}$/.test(value) && !["__proto__", "prototype", "constructor"].includes(value);
}

/** What the computer reports about one Agent program, for the phone's mode
 * list. Codes only: no path, account, proxy address or free text. */
export const ENGINE_READINESS_STATES = ["ready", "not_installed", "login_required", "blocked"] as const;
export const ENGINE_SIGN_IN_STATES = ["signed_in", "login_required", "unknown"] as const;
export type EngineReadiness = {
  state: typeof ENGINE_READINESS_STATES[number];
  signIn: typeof ENGINE_SIGN_IN_STATES[number];
  /** e.g. `cli_not_found`, `login_required`, `egress_shell_export_dynamic`. */
  reason?: string;
  /** Service clock (ms) when the computer last reported it. */
  checkedAt: number;
};
/** null when the report is not exactly this shape. */
export function parseEngineReadiness(engine: unknown, value: unknown): Omit<EngineReadiness, "checkedAt"> | null {
  const fail = () => null;
  if (!isEngine(engine) || !isRecord(value)) return fail();
  const { state, signIn, reason } = value;
  if (Object.keys(value).some(key => !["state", "signIn", "reason"].includes(key))) return fail();
  if (!(ENGINE_READINESS_STATES as readonly unknown[]).includes(state) || !(ENGINE_SIGN_IN_STATES as readonly unknown[]).includes(signIn)) return fail();
  if (reason !== undefined && (typeof reason !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(reason))) return fail();
  return { state: state as EngineReadiness["state"], signIn: signIn as EngineReadiness["signIn"], ...(reason === undefined ? {} : { reason }) };
}
