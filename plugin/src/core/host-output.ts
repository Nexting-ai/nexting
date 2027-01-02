import { formatWithOptions } from "node:util";
import type { Logger } from "./utils.js";

type Sink = Record<"info" | "warn" | "error", (line: string) => void>;

/** The host accepts one display string. Callers supply event names and safe counters. */
export function channelLogger(host: Sink | undefined, prefix: string): Logger | undefined {
  if (!host) return;
  const write = (level: keyof Sink) => (...args: unknown[]) => {
    const message = formatWithOptions({ colors: false, breakLength: Infinity }, ...args);
    host[level](prefix + " " + message.replace(/[\r\n]+/g, " "));
  };
  return { info: write("info"), warn: write("warn"), error: write("error") };
}

const knownFailures = new Set([
  "EACCES", "EADDRINUSE", "EADDRNOTAVAIL", "ECONNREFUSED", "ECONNRESET",
  "ENOENT", "ENOSPC", "EPERM", "ETIMEDOUT", "ERR_MODULE_NOT_FOUND",
]);

// Filesystem errors can contain a home directory. Network errors can include a
// complete request URL. Retain the actionable failure class without either.
export function failureKind(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code && knownFailures.has(code)) return code;
  if (error instanceof SyntaxError) return "invalid data";
  if (error instanceof Error && error.name === "AbortError") return "cancelled";
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  return "failed";
}
