import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Hermes API Server can return 200/stop even after its final provider error.
// Only accept the terminal reason in a new diagnostic for the exact session
// named by that response. Never parse the prompt, the error text or the reply.
export async function providerFailed(session: string | null, since: number,
    home = process.env.HERMES_HOME || join(homedir(), ".hermes")) {
  if (!session || !/^api-[0-9a-f]{16}$/.test(session)) return false;
  const dir = join(home, "sessions");
  try {
    for (const name of await readdir(dir)) {
      if (!name.startsWith("request_dump_" + session + "_") || !name.endsWith(".json")) continue;
      const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.birthtimeMs < since || info.mtimeMs < since ||
            (process.getuid && info.uid !== process.getuid())) continue;
        const prefix = Buffer.alloc(192);
        const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
        const match = /^\s*\{\s*"timestamp":\s*"[^"]+",\s*"session_id":\s*"([^"]+)",\s*"reason":\s*"(non_retryable_client_error|max_retries_exhausted)"/.exec(prefix.toString("utf8", 0, bytesRead));
        if (match?.[1] === session) return true;
      } finally { await file.close(); }
    }
  } catch { /* Optional local metadata may be absent for a separate provider. */ }
  return false;
}
