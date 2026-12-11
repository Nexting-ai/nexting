import fs from "node:fs";
import { randomUUID } from "node:crypto";

/** Non-secret ownership receipts only; no credentials or message contents. */
export function readAppThreadBindings(file: string): Map<string, string> {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 16 * 1024 * 1024) return new Map();
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return new Map();
    return new Map(Object.entries(value).filter((entry): entry is [string, string] =>
      /^[0-9a-f-]{36}$/i.test(entry[0]) && typeof entry[1] === "string" && /^[0-9a-f]{64}$/.test(entry[1])));
  } catch { return new Map(); }
}

export function saveAppThreadBinding(file: string, bindings: Map<string, string>, id: string, scope: string): void {
  const next = new Map(bindings);
  next.set(id, scope);
  const temporary = `${file}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(next)), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* rename consumed it */ }
  }
}
