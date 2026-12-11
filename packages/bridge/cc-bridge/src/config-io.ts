import { bridgeStateDir } from "./bridge-profile.js";
// Cross-platform config file IO for the bridge.
//
// Windows note: PowerShell 5's `Set-Content -Encoding UTF8` (and several other
// Windows text-writing paths) prepend a UTF-8 BOM (U+FEFF, bytes EF BB BF). A
// leading BOM makes `JSON.parse` throw ("Unexpected token in JSON"), so a config
// written that way (e.g. ~/.nexting/codex-bridge.json) reads as "no token" and
// the bridge exits. Strip the BOM before parsing so a BOM-prefixed config is
// accepted exactly like a clean one. No-op on files without a BOM, so darwin /
// Linux behavior is unchanged.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Engine } from "./types.js";

export type BridgeConfigEngine = Engine | "cursor" | "kimi" | "dsh" | "opencode" | "pi";

const BRIDGE_CONFIG_NAMES: Readonly<Record<BridgeConfigEngine, string>> = {
  claude: "cc-bridge.json",
  codex: "codex-bridge.json",
  cursor: "cursor-bridge.json",
  kimi: "kimi-bridge.json",
  opencode: "opencode-bridge.json",
  dsh: "dsh-bridge.json",
  pi: "pi-bridge.json",
};

export function bridgeConfigPath(
  engine: BridgeConfigEngine,
  home: string = os.homedir(),
): string {
  return path.join(bridgeStateDir(home), BRIDGE_CONFIG_NAMES[engine]);
}

export function defaultBridgeUrl(_engine: BridgeConfigEngine): never {
  throw new Error("selfhost_service_url_required");
}

/** Remove a leading UTF-8 BOM (U+FEFF) if present. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Read + BOM-strip + JSON.parse a config file. Throws on missing file or
 * invalid JSON (callers already wrap this in try/catch for the env fallback). */
export function readJsonConfigSync(file: string): unknown {
  return JSON.parse(stripBom(fs.readFileSync(file, "utf8")));
}

/** Synchronous atomic write (tmp + rename) with owner-only permissions by
 * default — config files carry tokens, so they must never exist world-readable
 * (the write-time mode covers creation; the chmod covers a stale tmp file
 * whose wider mode would otherwise survive the rename). */
export function writeJsonConfigSync(
  file: string,
  value: unknown,
  mode: number = 0o600,
): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, mode);
  } catch {
    /* best-effort on filesystems without posix modes */
  }
}
