import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertGrokSharedLeaderAllowed } from "./selfhost-policy.js";

export function buildGrokLeaderArgs(opts: {
  port: number;
  secret: string;
}): string[] {
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new Error("invalid grok leader port");
  }
  if (!opts.secret) throw new Error("grok leader secret required");
  return [
    "agent",
    "serve",
    "--bind",
    `127.0.0.1:${opts.port}`,
    "--secret",
    opts.secret,
  ];
}

export function ensureGrokCliUseLeader(toml: string): {
  text: string;
  changed: boolean;
} {
  const hasCli = /^\s*\[cli\]\s*$/m.test(toml);
  if (hasCli) {
    // Only the [cli] table's own key: another table may define use_leader.
    const lines = toml.split("\n");
    const start = lines.findIndex((line) => /^\s*\[cli\]\s*$/.test(line));
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i])) { end = i; break; }
    }
    for (let i = start + 1; i < end; i++) {
      if (!/^\s*use_leader\s*=/.test(lines[i])) continue;
      if (/^\s*use_leader\s*=\s*true\s*(?:#.*)?$/.test(lines[i])) return { text: toml, changed: false };
      lines[i] = "use_leader = true";
      return { text: lines.join("\n"), changed: true };
    }
    const withFlag = toml.replace(
      /^(\s*\[cli\]\s*)$/m,
      "$1\nuse_leader = true",
    );
    return { text: withFlag, changed: withFlag !== toml };
  }
  const block = "[cli]\nuse_leader = true\n";
  const trimmed = toml.trimEnd();
  const text = trimmed ? `${trimmed}\n\n${block}` : block;
  return { text, changed: true };
}

export function applyGrokUseLeaderConfig(
  home: string = os.homedir(),
): boolean {
  assertGrokSharedLeaderAllowed();
  const file = path.join(home, ".grok", "config.toml");
  let current = "";
  try {
    current = fs.readFileSync(file, "utf8");
  } catch {
    current = "";
  }
  const next = ensureGrokCliUseLeader(current);
  if (!next.changed) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, next.text);
  return true;
}

export type GrokLeaderState = {
  port: number;
  pid: number;
  startedAt: number;
  secret: string;
};
