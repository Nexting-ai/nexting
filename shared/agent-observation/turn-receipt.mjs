// Local observations only. No relay tokens, prompts, output, or model errors.
// The originating connector owns the lifetime of this exact invocation.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const digest = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const directory = (engine, domain) =>
  join(homedir(), ".nexting-selfhost", "turn-observations", digest(engine, domain));

export function startTurn(engine, domain, key) {
  if (!["openclaw", "hermes"].includes(engine) || !/^[a-z0-9-]{1,128}$/.test(domain ?? "") ||
      typeof key !== "string" || !key.trim() || key.length > 512) return;
  const turn = randomUUID();
  const dir = directory(engine, domain);
  const file = join(dir, turn + ".json");
  const startedAt = Date.now();
  function save(execution) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temp = file + "." + randomUUID();
      writeFileSync(temp, JSON.stringify({ version: 1, key, turn, pid: process.pid, startedAt, execution }),
        { mode: 0o600, flag: "wx" });
      renameSync(temp, file);
    } catch { console.warn("[nexting] local turn observation unavailable"); }
  }
  save("running");
  let settled = false;
  return (status) => {
    if (settled || !["completed", "failed", "interrupted", "unknown"].includes(status)) return;
    settled = true;
    save(status);
  };
}
