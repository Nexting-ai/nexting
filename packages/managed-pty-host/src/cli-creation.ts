import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MANAGED_ENGINE_PROFILES, ManagedPtyError, resolveManagedCliEngineByBinary,
  type ManagedCliEngine } from "@nexting/managed-pty";
import { ensurePrivateDirectory } from "./endpoint.js";

// The daemon's private directory is its local user/device partition. Board
// directories, mutable metadata, occupancy and the resume journal are not
// creation records. No RPC to import an ID or mint a receipt.
export class CliCreations {
  private readonly directory: string;

  constructor(dir: string) {
    this.directory = path.join(dir, "cli-creation-v1");
  }

  private record(engine: string, id: string) {
    const key = createHash("sha256").update(JSON.stringify([engine, id])).digest("hex");
    return { file: path.join(this.directory, key), value: "created-v1 " + key };
  }

  owns(engine: string, id: string): boolean {
    const { file, value } = this.record(engine, id);
    try {
      const stat = lstatSync(file);
      return lstatSync(this.directory).isDirectory() && stat.isFile() && stat.size === value.length &&
        readFileSync(file, "utf8") === value;
    } catch { return false; }
  }

  created(engine: string, id: string): void {
    const { file, value } = this.record(engine, id);
    ensurePrivateDirectory(this.directory);
    try { writeFileSync(file, value, { flag: "wx", mode: 0o600 }); }
    catch (error) { if (!this.owns(engine, id)) throw error; }
  }

  require(engine: string, id: string): void {
    if (!this.owns(engine, id)) throw new ManagedPtyError("external_session_unavailable",
      "Continue in the original application or terminal. No CLI creation record was found.");
  }
}

// A signed resume report identifies the current session. A switch inside the
// terminal must not transfer ownership. Require a matching new-only launch
// argument or an engine-issued UUIDv7 generated during this new launch.
export function matchesNewLaunch(engine: string, requested: string | undefined, id: string, start: number, now: number) {
  if (requested && (engine === "claude" || engine === "pi")) return id === requested;
  if (requested) return false;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return false;
  const issued = Number.parseInt(id.slice(0, 13).replace("-", ""), 16);
  return issued >= start && issued <= now;
}

// Other spellings of the resume switches, as the programs document them.
const OTHER_RESUME_FLAGS: Partial<Record<ManagedCliEngine, readonly string[]>> = {
  claude: ["-r"],
  gemini: ["-r"],
  kimi: ["-S", "-r", "--resume", "-C"],
  pi: ["-r", "--resume"],
};

// Direct native resume requests must pass through launch_session's target,
// privilege, workspace, origin and occupancy checks. For --session-id, Claude Code
// starts a new session and Pi opens the one it finds.
export function rejectRawResume(command: string, args: readonly string[] = []) {
  const engine = resolveManagedCliEngineByBinary(command);
  if (!engine) return;
  const profile = MANAGED_ENGINE_PROFILES[engine].resume;
  const resume = profile.kind === "subcommand"
    ? args.includes(profile.keyword)
    : args.some(arg => [...profile.acceptedFlags, ...OTHER_RESUME_FLAGS[engine] ?? []].some(flag =>
      (flag !== "--session-id" || engine === "pi") && (arg === flag || arg.startsWith(flag + "="))));
  if (resume || args.some(arg => arg === "--continue" || arg === "-c" && engine !== "codex"))
    throw new ManagedPtyError("resume_requires_launch_session", "Use launch_session to continue a CLI session.");
}
