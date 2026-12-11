import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { resolveCliForLaunch } from "../../cli-paths.js";

export type GrokBinDeps = {
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  exists?: (p: string) => boolean;
};

export function resolveGrokBin(deps: GrokBinDeps = {}): string | null {
  if (Object.keys(deps).length === 0) return resolveCliForLaunch("grok");
  const env = deps.env ?? process.env;
  const home = (deps.homedir ?? os.homedir)();
  const exists = deps.exists ?? ((p: string) => fs.existsSync(p));
  const candidates = [
    env.NEXTING_GROK_BIN,
    path.join(home, ".grok/bin/grok"),
    path.join(home, ".grok/bin/grok.exe"),
    path.join(home, ".local/bin/grok"),
    path.join(home, ".local/bin/grok.exe"),
    "/opt/homebrew/bin/grok",
    "/usr/local/bin/grok",
  ].filter((p): p is string => typeof p === "string" && p.length > 0);
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}
