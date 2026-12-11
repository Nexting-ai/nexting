import { bridgeStateDir } from "../bridge-profile.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type CursorCreatedTerminal = {
  cwd: string;
};

export function cursorCreatedTerminalStorePath(home = os.homedir()): string {
  return path.join(bridgeStateDir(home), "cursor-created-terminals.json");
}

export function rememberCreatedTerminal(
  terminals: Record<string, CursorCreatedTerminal>,
  nativeThreadId: string,
  cwd: string,
): Record<string, CursorCreatedTerminal> {
  const id = nativeThreadId.trim().toLowerCase();
  const folder = cwd.trim();
  if (!UUID_PATTERN.test(id) || !folder.startsWith("/")) return terminals;
  const current = terminals[id];
  if (current?.cwd === folder) return terminals;
  return { ...terminals, [id]: { cwd: folder } };
}

export function loadCursorCreatedTerminalStore(
  file: string,
): Record<string, CursorCreatedTerminal> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    let out: Record<string, CursorCreatedTerminal> = {};
    for (const [id, value] of Object.entries(parsed)) {
      const cwd = value && typeof value === "object" && !Array.isArray(value)
        && typeof (value as { cwd?: unknown }).cwd === "string"
        ? (value as { cwd: string }).cwd
        : "";
      out = rememberCreatedTerminal(out, id, cwd);
    }
    return out;
  } catch {
    return {};
  }
}

export function saveCursorCreatedTerminalStore(
  file: string,
  terminals: Record<string, CursorCreatedTerminal>,
): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(terminals)}\n`, { mode: 0o600 });
}
