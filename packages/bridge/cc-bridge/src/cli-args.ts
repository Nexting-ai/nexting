// Small pure helpers for parsing `claude` CLI args (kept out of cli.ts so they
// are unit-testable without triggering cli.ts's main()).

/** The claude session id a `term` invocation will run: explicit
 * --resume/--session-id if present, else undefined (caller injects a fresh one).
 * Knowing it up-front lets the bridge tell the phone which live pty == which
 * session, so a phone send injects into THAT claude (no separate resume spawn). */
export function sessionIdFromArgs(args: string[]): string | undefined {
  for (const flag of ["--resume", "--session-id"]) {
    const i = args.indexOf(flag);
    if (i >= 0 && args[i + 1]) return args[i + 1];
  }
  return undefined;
}
