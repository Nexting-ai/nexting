/** NextingComputerErrorInfo (NextingAgentPaperPolicy.swift:4-43). */
export type ComputerErrorInfo = {
  source: string;
  code: string;
  retryable: boolean;
  resetAt?: string;
  execution: string;
};
const SOURCES = new Set([
  "nexting_billing",
  "provider",
  "transport",
  "harness",
]);
const EXECUTIONS = new Set(["not_started", "unknown"]);

export function decodeErrorInfo(raw: unknown): ComputerErrorInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.source !== "string" || !SOURCES.has(value.source))
    return null;
  if (typeof value.execution !== "string" || !EXECUTIONS.has(value.execution))
    return null;
  if (typeof value.code !== "string" || typeof value.retryable !== "boolean")
    return null;
  return {
    source: value.source,
    code: value.code,
    retryable: value.retryable,
    execution: value.execution,
    ...(typeof value.resetAt === "string" ? { resetAt: value.resetAt } : {}),
  };
}
