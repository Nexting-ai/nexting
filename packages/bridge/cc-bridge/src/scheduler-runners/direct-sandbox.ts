import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SchedulerEngineId } from "./types.js";

// ACP permission requests alone cannot prevent an engine from issuing a write.
// Only an embedded child with OS-enforced filesystem restrictions may answer
// a direct question. No generic "allow unconfined" fallback.
const database = (name: string) => ["", "-shm", "-wal", "-journal"].map(suffix => name + suffix);
const stores: Partial<Record<SchedulerEngineId, string[]>> = {
  antigravity: ["antigravity-cli", "antigravity"].flatMap(dir =>
    ["annotations", "brain", "cache", "conversations", "crashes", "log", "presence", "history.jsonl",
      "cli.log", ...database("conversation_summaries.db")].map(file => ".gemini/" + dir + "/" + file)),
  kimi: [".projects-write-lock", "projects.json", "cache", "locks", "logs", "sessions", "session_index.jsonl", "search-index", "telemetry"]
    .map(dir => ".kimi-code/" + dir),
  opencode: ["shell", "log", "snapshot", ...database("opencode.db")].map(file => ".local/share/opencode/" + file),
  // The ACP launcher regenerates its runtime manifest on each startup.
  dsh: [".dsh/sessions", ".dsh/storages", ".dsh/profiles/acp/cordis.yml"],
  hermes: ["logs", "sessions", "cache", ...database("state.db"), ...database("response_store.db")]
    .map(file => ".hermes/" + file),
  openclaw: [], // Embedded in a private state directory, never via the gateway.
};

export const canConfineDirect = (engine: SchedulerEngineId) =>
  process.platform === "darwin" && !!stores[engine] && fs.existsSync("/usr/bin/sandbox-exec");

export function directSandbox(engine: SchedulerEngineId, cwd: string, env: NodeJS.ProcessEnv) {
  if (!canConfineDirect(engine)) throw new Error("direct_confinement_unavailable");
  const home = fs.realpathSync(env.HOME || os.homedir());
  const work = fs.realpathSync(cwd);
  const roots = stores[engine]!.map(dir => path.join(home, dir));
  // Use parameterized paths. A link in an allowed store never grants write
  // access to its destination. The work tree wins even inside a state folder.
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nexting-answer-"));
  const args = ["-D", "WORK=" + work];
  const permits = [...roots, scratch].map((root, i) => {
    args.push("-D", "STATE" + i + "=" + root);
    return '(subpath (param "STATE' + i + '"))';
  });
  if (engine === "kimi") {
    // Kimi updates its project index by atomic rename under a write lock.
    args.push("-D", "KIMI=" + path.join(home, ".kimi-code"));
    permits.push('(require-all (subpath (param "KIMI")) (regex #"/([.]projects-write-lock[.]lock|([.]projects-write-lock|projects[.]json)[.]tmp[.][0-9]+[.][0-9a-fA-F-]+)$"))');
  }
  const profile = [
    "(version 1)", "(allow default)", "(deny file-write*)",
    '(allow file-write* (literal "/dev/null") ' + permits.join(" ") + ")",
    '(deny file-write* (subpath (param "WORK")))',
  ].join("\n");
  return {
    bin: "/usr/bin/sandbox-exec", args: [...args, "-p", profile], scratch,
    env: { ...env, TMPDIR: scratch, TMP: scratch, TEMP: scratch },
    dispose: () => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 2 }),
  };
}
