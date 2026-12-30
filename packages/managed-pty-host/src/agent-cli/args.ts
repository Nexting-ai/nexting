import { ManagedPtyError } from "@nexting/managed-pty";

export interface ParsedAgentCliArgs {
  readonly command: string;
  readonly flags: Record<string, string | boolean>;
  readonly positional: readonly string[];
}

const VALUE_FLAGS = new Set<string>([
  "dir",
  "socket",
  "engine",
  "cwd",
  "handle",
  "isolation",
  "base-ref",
  "branch",
  "access",
  "brief",
  "scope",
  "model",
  "command",
  "to",
  "summary",
  "kind",
  "body",
  "body-file",
  "refs",
  "idempotency-key",
  "since",
  "seqs",
  "limit",
  "timeout",
  "workspace-id",
  "account",
  "signal",
  "target",
  "title",
  "prompt",
  "state",
  "lines",
  "max-bytes",
  "root",
  "home",
]);

const BOOLEAN_FLAGS = new Set<string>([
  "json",
  "help",
  "can-spawn-helpers",
  "include-artifacts",
  "include-history",
  "cleanup-workspace",
  "force",
  "dry-run",
]);

const OPTIONAL_BOOL_VALUE_FLAGS = new Set<string>(["mentions-only"]);

export function parseAgentCliArgs(argv: readonly string[]): ParsedAgentCliArgs {
  let command: string | undefined;
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (raw === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (raw === "-h") {
      flags.help = true;
      continue;
    }
    if (raw.startsWith("--") && raw.length > 2) {
      const eqIdx = raw.indexOf("=");
      const key = eqIdx >= 0 ? raw.slice(2, eqIdx) : raw.slice(2);
      const inlineValue = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;

      if (BOOLEAN_FLAGS.has(key)) {
        if (inlineValue !== undefined) {
          flags[key] = parseBooleanLiteral(key, inlineValue);
        } else {
          flags[key] = true;
        }
        continue;
      }

      if (OPTIONAL_BOOL_VALUE_FLAGS.has(key)) {
        if (inlineValue !== undefined) {
          flags[key] = parseBooleanLiteral(key, inlineValue);
        } else {
          const next = argv[i + 1];
          if (next === "true" || next === "false") {
            flags[key] = next === "true";
            i += 1;
          } else {
            flags[key] = true;
          }
        }
        continue;
      }

      if (VALUE_FLAGS.has(key)) {
        if (inlineValue !== undefined) {
          flags[key] = inlineValue;
        } else {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith("--")) {
            throw new ManagedPtyError("invalid_args", `Missing value for --${key}`);
          }
          flags[key] = next;
          i += 1;
        }
        continue;
      }

      throw new ManagedPtyError("invalid_args", `Unknown flag --${key}`);
    }

    if (!command) {
      command = raw;
    } else {
      positional.push(raw);
    }
  }

  return {
    command: command ?? (flags.help ? "help" : "help"),
    flags,
    positional,
  };
}

function parseBooleanLiteral(flag: string, value: string): boolean {
  const lower = value.trim().toLowerCase();
  if (lower === "true" || lower === "1") return true;
  if (lower === "false" || lower === "0") return false;
  throw new ManagedPtyError(
    "invalid_args",
    `Invalid boolean value "${value}" for --${flag}; expected true or false`,
  );
}

export function getStringFlag(
  flags: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const val = flags[name];
  return typeof val === "string" ? val : undefined;
}

export function getBoolFlag(
  flags: Record<string, string | boolean>,
  name: string,
): boolean | undefined {
  const val = flags[name];
  return typeof val === "boolean" ? val : undefined;
}

export function parseNonNegativeInt(raw: unknown, field: string): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new ManagedPtyError("invalid_args", `${field} must be a non-negative integer`);
  }
  return n;
}

export function parsePositiveInt(raw: unknown, field: string): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new ManagedPtyError("invalid_args", `${field} must be a positive integer >= 1`);
  }
  return n;
}

export function parseCsvList(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function parseSeqList(raw: string): number[] {
  const parts = parseCsvList(raw);
  if (parts.length === 0) {
    throw new ManagedPtyError("invalid_args", "--seqs must contain at least one sequence number");
  }
  return parts.map((part) => {
    const cleaned = part.startsWith("#") ? part.slice(1) : part;
    return parsePositiveInt(cleaned, "seqs entry");
  });
}
