import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { bridgeStateDir } from "./bridge-profile.js";

export const RELAY_UNAVAILABLE = "external_session_unavailable";
export const RELAY_MESSAGE = "这条会话不能在这里继续。请在电脑上的原应用或终端里打开它，或新建一条会话。 " +
  "This conversation cannot continue here. Open it in its app or a terminal on your computer, or start a new one.";
export class ExternalSessionUnavailable extends Error {
  readonly code = RELAY_UNAVAILABLE;
  constructor() { super(RELAY_MESSAGE); }
}

export interface CliCreationEvidence {
  owns(id: string): boolean;
}

/** All independent process launchers, including terminal hosts, must check
 * this at dispatch. A live forwarding channel never authorizes a resume. */
export function allowCliResume(evidence: CliCreationEvidence | undefined, id: string): boolean {
  return evidence?.owns(id) === true;
}

/** The permission modes a client can choose when it creates a Codex session. */
const CHOSEN_MODES = ["on-request", "on-failure", "never"];

export interface SessionOwnership extends CliCreationEvidence {
  /** Only after the CLI answers a new-session request with its native id.
   * The permission mode chosen for the session becomes part of the record. */
  created(id: string, mode?: string): void;
  /** Clients name the mode only once. Codex resumed without it has full access. */
  chosenMode?(id: string): string | undefined;
}

function key(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * Creation provenance is independent of the current connection, catalog and
 * execution lease. No backfill from imported histories, system_init on resume,
 * request fields or process discovery. One immutable record per native id so
 * concurrent workers cannot replace each other's receipts.
 */
export function sessionOwnership(engine: string, account: string, device: string,
  root = bridgeStateDir()): SessionOwnership {
  const namespace = key([engine, account, device]);
  const directory = path.join(root, "cli-creation-v1", namespace);
  const valid = (id: string) => !!engine.trim() && !!account.trim() && !!device.trim() && typeof id === "string" &&
    !!id && id.trim() === id && id !== "new" && !id.startsWith("new:") && id.length <= 1024;
  const file = (id: string) => path.join(directory, key(id));
  const proof = (id: string) => key(["cli-create-v1", namespace, id]);
  const record = (id: string): { mode?: string } | undefined => {
    if (!valid(id)) return undefined;
    try {
      const stat = fs.lstatSync(file(id));
      if (!fs.lstatSync(directory).isDirectory() || !stat.isFile() || stat.size > 128) return undefined;
      const text = fs.readFileSync(file(id), "utf8");
      if (text === proof(id)) return {};
      const mode = CHOSEN_MODES.find((mode) => text === `${proof(id)} ${mode}`);
      return mode ? { mode } : undefined;
    } catch {
      // Unavailable and damaged records confer no authority to start a CLI.
      return undefined;
    }
  };
  return {
    created(id, mode) {
      if (!valid(id)) throw new Error("invalid_cli_creation_receipt");
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      try {
        fs.writeFileSync(file(id), proof(id) + (mode && CHOSEN_MODES.includes(mode) ? ` ${mode}` : ""),
          { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !this.owns(id)) throw error;
      }
    },
    owns: (id) => !!record(id),
    chosenMode: (id) => record(id)?.mode,
  };
}
