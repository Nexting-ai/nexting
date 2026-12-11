import { execFile, execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync } from "node:fs";
import { hostTerminalAutomationEnabled } from "./bridge-profile.js";

export const GHOSTTY_CTL_ARGUMENT = "--ghostty-ctl";
export const DEFAULT_NEXTING_CTL =
  "/Applications/Nexting.app/Contents/MacOS/Nexting";

export type GhosttyCtlKind = "osascript" | "jxa" | "preflight" | "key-return" | "observe-jxa";

export type GhosttyCtlExec = (
  file: string,
  args: readonly string[],
  options: ExecFileSyncOptionsWithStringEncoding & { input?: string },
) => string;

export class GhosttyCtlMissingError extends Error {
  constructor() {
    super("ghostty-ctl missing: Nexting.app is not installed");
    this.name = "GhosttyCtlMissingError";
  }
}

/** Keep the unavailable-helper identity: callers must not reinterpret a
 * policy refusal as an empty terminal list and fall back to a tty probe. */
export class GhosttyCtlDisabledError extends GhosttyCtlMissingError {
  constructor() {
    super();
    this.name = "GhosttyCtlDisabledError";
    this.message = "host_terminal_automation_disabled_for_selfhost";
  }
}

export function resolveGhosttyCtlPath(opts?: {
  env?: NodeJS.ProcessEnv;
  exists?: (filePath: string) => boolean;
}): string | null {
  const env = opts?.env ?? process.env;
  if (!hostTerminalAutomationEnabled(env)) return null;
  const exists = opts?.exists ?? ((filePath: string) => existsSync(filePath));
  const fromEnv = env.NEXTING_GHOSTTY_CTL?.trim();
  if (fromEnv && exists(fromEnv)) return fromEnv;
  if (exists(DEFAULT_NEXTING_CTL)) return DEFAULT_NEXTING_CTL;
  return null;
}

export function runGhosttyCtl(
  kind: GhosttyCtlKind,
  script = "",
  opts?: {
    exec?: GhosttyCtlExec;
    resolvePath?: () => string | null;
    timeout?: number;
    log?: (line: string) => void;
  },
): string {
  if (!hostTerminalAutomationEnabled()) throw new GhosttyCtlDisabledError();
  const helper = (opts?.resolvePath ?? (() => resolveGhosttyCtlPath()))();
  if (!helper) throw new GhosttyCtlMissingError();
  const exec = opts?.exec ?? execFileSync;
  const started = Date.now();
  try {
    return exec(helper, [GHOSTTY_CTL_ARGUMENT, kind], {
      encoding: "utf8",
      // The helper's own watchdogs end by 8 s (lock wait + one liveness read +
      // a 4 s script); this outer bound only catches a helper that never exits.
      timeout: opts?.timeout ?? 10_000,
      input: script,
    });
  } catch (error) {
    (opts?.log ?? console.log)(ghosttyCtlFailureLine(kind, Date.now() - started, error));
    throw error;
  }
}

const CTL_FAILURE_TOKEN =
  /terminal_automation_(?:permission_unavailable|unavailable|busy|output_limit|failed \(-?\d+\))|tab-not-found|no-session-id/;

/** One content-free line per failed helper call: which channel, how long, and
 * the helper's fixed token. Pauses were otherwise impossible to attribute. */
export function ghosttyCtlFailureLine(kind: GhosttyCtlKind, ms: number, error: unknown): string {
  const err = error as { stderr?: unknown; status?: unknown; signal?: unknown; code?: unknown };
  const stderr = typeof err?.stderr === "string" ? err.stderr : "";
  const token = stderr.match(CTL_FAILURE_TOKEN)?.[0]
    ?? (err?.code === "ETIMEDOUT" || err?.signal === "SIGTERM" ? "helper_timeout" : "unknown");
  const status = typeof err?.status === "number" ? err.status : "none";
  return `[ghostty-ctl] ${kind} failed ms=${ms} exit=${status} reason=${token}`;
}

/** Quiet read protocol: old helpers reject this command; never fall back to PATH osascript. */
export function observeGhosttyTabs(script: string): Promise<string> {
  if (!hostTerminalAutomationEnabled()) return Promise.reject(new GhosttyCtlDisabledError());
  const helper = resolveGhosttyCtlPath();
  if (!helper) return Promise.reject(new GhosttyCtlMissingError());
  return new Promise((resolve, reject) => {
    const child = execFile(helper, [GHOSTTY_CTL_ARGUMENT, "observe-jxa"], {
      encoding: "utf8", timeout: 8_000, maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      if (!hostTerminalAutomationEnabled()) reject(new GhosttyCtlDisabledError());
      else if (error) reject(error);
      else resolve(stdout);
    });
    // An old helper can reject the protocol before consuming stdin.
    child.stdin?.on("error", () => {});
    child.stdin?.end(script);
  });
}
