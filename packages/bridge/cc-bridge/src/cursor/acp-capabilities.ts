import { createHash } from "node:crypto";

export type CursorCapabilitySnapshot = {
  protocolVersion: number;
  agentName?: string;
  agentVersion?: string;
  authMethodIds: string[];
  modeIds: string[];
  modelIds: string[];
  supports: {
    list: boolean;
    resume: boolean;
    load: boolean;
    close: boolean;
    cancel: boolean;
    images: boolean;
    sessionInfoUpdate: boolean;
    worktree: boolean;
  };
  revision: string;
};

type JsonPrimitive = string | number | boolean | null;
type CanonicalValue = JsonPrimitive | CanonicalValue[] | { [key: string]: CanonicalValue };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : undefined;
}

function advertised(value: unknown): boolean {
  return value === true || isRecord(value);
}

function uniqueStrings(values: unknown[], sort = false): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const string = boundedString(value);
    if (!string || seen.has(string)) continue;
    seen.add(string);
    result.push(string);
  }
  return sort ? result.sort((left, right) => left.localeCompare(right)) : result;
}

function configOptionValues(options: unknown, category: "mode" | "model"): string[] {
  if (!Array.isArray(options)) return [];
  // Cursor's parameterized picker also categorizes Fast under "model".
  // Prefer the actual selector so true/false cannot become model identities.
  const exactSelector = options.some(option => isRecord(option) && (option.id ?? option.configId) === category);
  const values: unknown[] = [];
  for (const candidate of options) {
    if (!isRecord(candidate)) continue;
    const id = boundedString(candidate.id) ?? boundedString(candidate.configId);
    const semanticCategory = boundedString(candidate.category);
    if (id !== category && (exactSelector || semanticCategory !== category)) continue;
    const choices = candidate.options;
    if (!Array.isArray(choices)) continue;
    for (const choice of choices) {
      if (!isRecord(choice)) continue;
      if (Array.isArray(choice.options)) {
        for (const groupedChoice of choice.options) {
          if (isRecord(groupedChoice)) values.push(groupedChoice.value);
        }
      } else {
        values.push(choice.value);
      }
    }
  }
  return uniqueStrings(values);
}

function modeStateValues(value: unknown): string[] {
  if (!isRecord(value) || !Array.isArray(value.availableModes)) return [];
  return uniqueStrings(
    value.availableModes.map((mode) => (isRecord(mode) ? mode.id : undefined)),
  );
}

function canonicalize(value: unknown): CanonicalValue | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalize(entry) ?? null);
  }
  if (!isRecord(value)) return undefined;
  const result: Record<string, CanonicalValue> = Object.create(null) as Record<
    string,
    CanonicalValue
  >;
  for (const key of Object.keys(value).sort()) {
    const normalized = canonicalize(value[key]);
    if (normalized !== undefined) result[key] = normalized;
  }
  return result;
}

export function canonicalCursorJson(value: unknown): string {
  return JSON.stringify(canonicalize(value) ?? null);
}

/**
 * Normalizes the agent initialize response plus any session-new configuration
 * fields into the small, versioned capability surface Nexting is prepared to
 * render. Unknown ACP extensions never become capabilities implicitly.
 */
export function normalizeCursorCapabilities(input: unknown): CursorCapabilitySnapshot {
  const root = isRecord(input) ? input : {};
  const agentInfo = isRecord(root.agentInfo) ? root.agentInfo : {};
  const agentCapabilities = isRecord(root.agentCapabilities)
    ? root.agentCapabilities
    : {};
  const nestedSessionCapabilities = isRecord(agentCapabilities.sessionCapabilities)
    ? agentCapabilities.sessionCapabilities
    : {};
  const directSessionCapabilities = isRecord(root.sessionCapabilities)
    ? root.sessionCapabilities
    : {};
  const sessionCapabilities = {
    ...directSessionCapabilities,
    ...nestedSessionCapabilities,
  };
  const promptCapabilities = isRecord(agentCapabilities.promptCapabilities)
    ? agentCapabilities.promptCapabilities
    : {};
  const configOptions = Array.isArray(root.configOptions)
    ? root.configOptions
    : Array.isArray(sessionCapabilities.configOptions)
      ? sessionCapabilities.configOptions
      : [];
  const authMethods = Array.isArray(root.authMethods) ? root.authMethods : [];

  const protocolVersion =
    typeof root.protocolVersion === "number" &&
    Number.isSafeInteger(root.protocolVersion) &&
    root.protocolVersion > 0
      ? root.protocolVersion
      : 1;
  const agentName = boundedString(agentInfo.name);
  const agentVersion = boundedString(agentInfo.version);
  const authMethodIds = uniqueStrings(
    authMethods.map((method) => (isRecord(method) ? method.id : undefined)),
    true,
  );
  const modeIds = uniqueStrings([
    ...modeStateValues(root.modes),
    ...configOptionValues(configOptions, "mode"),
  ]);
  const modelIds = configOptionValues(configOptions, "model");

  const unsigned = {
    protocolVersion,
    ...(agentName ? { agentName } : {}),
    ...(agentVersion ? { agentVersion } : {}),
    authMethodIds,
    modeIds,
    modelIds,
    supports: {
      list: advertised(sessionCapabilities.list),
      resume: advertised(sessionCapabilities.resume),
      load:
        agentCapabilities.loadSession === true ||
        advertised(sessionCapabilities.load),
      close: advertised(sessionCapabilities.close),
      // session/cancel is a required ACP baseline method.
      cancel: true,
      images: promptCapabilities.image === true,
      sessionInfoUpdate: advertised(sessionCapabilities.sessionInfoUpdate),
      worktree:
        agentCapabilities.worktree === true ||
        (isRecord(root.cursorCapabilities) && root.cursorCapabilities.worktree === true),
    },
  };

  return {
    ...unsigned,
    revision: createHash("sha256").update(canonicalCursorJson(unsigned)).digest("hex"),
  };
}
