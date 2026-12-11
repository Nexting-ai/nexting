import { bridgeStateDir } from "./bridge-profile.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Read the already-selected credential once at worker startup. The retired
 * account center is never started, and no profile or official login is changed. */
export function readLegacyClaudeCredentialEnv(home = os.homedir()): Record<string, string> {
  const root = path.join(bridgeStateDir(home), "agent-accounts", "claude");
  try {
    const id = fs.readFileSync(path.join(root, "active"), "utf8").trim();
    if (!/^acc_[a-zA-Z0-9_-]+$/.test(id)) return {};
    const profile = path.join(root, id);
    const metadata: unknown = JSON.parse(fs.readFileSync(path.join(profile, "metadata.json"), "utf8"));
    if (!metadata || typeof metadata !== "object" || !("authKind" in metadata)
      || metadata.authKind !== "cc-setup-token") return {};
    const token = fs.readFileSync(path.join(profile, "token"), "utf8").trim();
    return token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {};
  } catch {
    return {};
  }
}
