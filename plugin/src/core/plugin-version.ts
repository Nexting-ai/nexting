import { existsSync, readFileSync } from "node:fs";

// The same source runs from src/core in development and dist/src/core in an
// installed package. Match the plugin manifest before trusting a package.json.
function readPluginVersion(): string {
  for (const path of ["../../", "../../../"]) {
    const root = new URL(path, import.meta.url);
    if (!existsSync(new URL("openclaw.plugin.json", root))) continue;
    const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
    if (typeof version === "string" && version.trim()) return version;
    throw new Error("The plugin package has no version.");
  }
  throw new Error("Cannot locate the OpenClaw plugin manifest.");
}

export const PLUGIN_VERSION = readPluginVersion();
