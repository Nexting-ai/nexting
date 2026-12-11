export type GrokShimRoute = {
  mode: "passthrough" | "managed";
  reason:
    | "disabled"
    | "no-real-grok"
    | "not-a-tty"
    | "print-mode"
    | "non-interactive-subcommand"
    | "interactive";
};

const PASSTHROUGH_FIRST_ARGS = new Set([
  "agent",
  "login",
  "update",
  "mcp",
  "sessions",
  "doctor",
  "config",
  "--version",
  "-v",
  "--help",
  "-h",
]);

const PRINT_FLAGS = new Set([
  "-p",
  "--single",
  "--prompt-file",
  "--prompt-json",
]);

export function decideGrokShimRoute(o: {
  args: string[];
  disabled: boolean;
  haveRealBin: boolean;
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
}): GrokShimRoute {
  if (o.disabled) return { mode: "passthrough", reason: "disabled" };
  if (!o.haveRealBin) return { mode: "passthrough", reason: "no-real-grok" };
  if (!o.stdinIsTTY || !o.stdoutIsTTY) {
    return { mode: "passthrough", reason: "not-a-tty" };
  }
  if (o.args.some((a) => PRINT_FLAGS.has(a))) {
    return { mode: "passthrough", reason: "print-mode" };
  }
  if (o.args.length > 0 && PASSTHROUGH_FIRST_ARGS.has(o.args[0])) {
    return { mode: "passthrough", reason: "non-interactive-subcommand" };
  }
  return { mode: "managed", reason: "interactive" };
}

export function buildGrokManagedArgs(args: string[]): string[] {
  if (args.includes("--no-leader") || args.includes("--leader")) return [...args];
  return ["--leader", ...args];
}
