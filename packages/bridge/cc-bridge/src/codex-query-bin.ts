import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCodexQueryBinFrom } from "./engine/codex-adapter.js";
import { customCliPath, resolveCliForLaunch } from "./cli-paths.js";

// The Store execution alias/GUI is not a CLI. Query only the current user's
// registered package, then use its actual resources binary, as on macOS.
const PACKAGE_PROBE = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); @(Get-AppxPackage -Name 'OpenAI.Codex*' | Select-Object -First 16 -ExpandProperty InstallLocation) | ConvertTo-Json -Compress";

async function registeredPackageRoots(): Promise<string[]> {
  const powershell = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise(resolve => {
    execFile(powershell, ["-NoProfile", "-NonInteractive", "-Command", PACKAGE_PROBE],
      { windowsHide: true, timeout: 3000, maxBuffer: 64 * 1024, encoding: "utf8" }, (error, stdout) => {
        if (error) return resolve([]);
        try {
          const value: unknown = JSON.parse(stdout);
          resolve((Array.isArray(value) ? value : [value]).filter((root): root is string => typeof root === "string"));
        } catch { resolve([]); }
      });
  });
}

/** Read-only catalog queries may use the official Windows App's bundled CLI.
 * Keep this out of the execution resolver: catalog access does not grant an
 * execution route or prove the App's live control transport is available. */
export async function resolveCodexCatalogQueryBin(options: {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (file: string) => boolean;
  packageRoots?: () => Promise<string[]>;
} = {}): Promise<string> {
  const home = options.home ?? os.homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? fs.existsSync;
  const context = { home, env, platform };
  // An explicit selection owns every new CLI child, including catalog reads.
  // Missing or replaced selections must fail closed before automatic discovery.
  if (customCliPath("codex", context)) return resolveCliForLaunch("codex", context);
  const fallback = resolveCodexQueryBinFrom({ home, env, platform, exists });
  if (platform !== "win32" || fallback !== "codex") return fallback;
  const local = env.LOCALAPPDATA ?? path.win32.join(home, "AppData", "Local");
  const localBinary = path.win32.join(local, "Programs", "Codex", "resources", "codex.exe");
  if (exists(localBinary)) return localBinary;
  const roots = await (options.packageRoots ?? registeredPackageRoots)();
  for (const root of roots) {
    if (!path.win32.isAbsolute(root) || root.startsWith("\\\\")) continue;
    const binary = path.win32.join(root, "app", "resources", "codex.exe");
    if (exists(binary)) return binary;
  }
  return fallback;
}
