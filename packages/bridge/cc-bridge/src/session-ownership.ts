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

export interface SessionOwnership extends CliCreationEvidence {
  /** Only after the CLI answers a new-session request with its native id. */
  created(id: string): void;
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
  return {
    created(id) {
      if (!valid(id)) throw new Error("invalid_cli_creation_receipt");
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      try {
        fs.writeFileSync(file(id), proof(id), { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !this.owns(id)) throw error;
      }
    },
    owns(id) {
      if (!valid(id)) return false;
      try {
        const stat = fs.lstatSync(file(id));
        return fs.lstatSync(directory).isDirectory() && stat.isFile() && stat.size === 64 && fs.readFileSync(file(id), "utf8") === proof(id);
      } catch {
        // Unavailable and damaged records confer no authority to start a CLI.
        return false;
      }
    },
  };
}
