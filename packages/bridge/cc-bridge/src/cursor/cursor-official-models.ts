import { execFile } from "node:child_process";
import { resolveCliForLaunch, cliInvocation } from "../cli-paths.js";
import { promisify } from "node:util";
import {
  parseCursorAgentModels,
  type CursorOfficialModel,
} from "./cursor-model-catalog.js";

const execFileAsync = promisify(execFile);

let cached: { at: number; path: string; models: CursorOfficialModel[] } | null = null;
const CACHE_MS = 60_000;

export async function listOfficialCursorModels(
  agentPath = resolveCliForLaunch("cursor"),
): Promise<CursorOfficialModel[]> {
  if (cached?.path === agentPath && Date.now() - cached.at < CACHE_MS) return cached.models;
  try {
    const invocation = cliInvocation(agentPath, ["--list-models"]);
    const { stdout } = await execFileAsync(invocation.command, invocation.args, {
      timeout: 20_000,
      maxBuffer: 1024 * 1024,
      env: invocation.env ?? process.env,
    });
    const models = parseCursorAgentModels(String(stdout ?? ""));
    cached = { at: Date.now(), path: agentPath, models };
    return models;
  } catch {
    return cached?.path === agentPath ? cached.models : [];
  }
}
