import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

// Official Windows package 2026.10.22-27dcf5f, from cursor.com/install?win32=true.
// Recognize the wrappers as data; neither cmd.exe nor PowerShell is executed.
const CMD_SHA256 = "044bb587ab016ec3a45ad7dba6a7f415748d189c33dfeabb07bb49d29e2efe7f";
const PS1_SHA256 = "11169ef90694ac10c60e685761b25be5848f92d44cfe5ee6a89010ed5735eff7";
const CMD_PROMOTE = String.raw`@echo off
rem cursor-agent-promote-staged
if exist "%~dp0versions\promote-staged.cmd" call "%~dp0versions\promote-staged.cmd"
if errorlevel 1 exit /b 1`;
const PS1_PROMOTE = String.raw`# cursor-agent-promote-staged
$promoteStaged = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Definition) "versions\promote-staged.cmd"
if (Test-Path -LiteralPath $promoteStaged) {
  & $promoteStaged
  if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}`;

function normalize(text: string): string { return text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim(); }
function matches(text: string, expected: string, promote: string): boolean {
  let body = normalize(text);
  if (body.startsWith(promote + "\n")) body = body.slice(promote.length).trimStart();
  return createHash("sha256").update(body).digest("hex") === expected;
}
function read(file: string): string {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("cli_shim_unsupported");
  return fs.readFileSync(file, "utf8");
}

export type CursorWindowsInvocation = {
  command: string; args: string[]; env: NodeJS.ProcessEnv;
  identityFiles: string[]; launcherEngine: "cursor";
};

export function cursorWindowsInvocation(file: string, text: string, args: string[], env: NodeJS.ProcessEnv): CursorWindowsInvocation | null {
  const basename = path.win32.basename(file).toLowerCase();
  if ((basename !== "cursor-agent.cmd" && basename !== "agent.cmd") || !matches(text, CMD_SHA256, CMD_PROMOTE)) return null;
  try {
    const root = path.win32.dirname(file), companion = path.win32.join(root, basename.replace(/\.cmd$/, ".ps1"));
    if (!matches(read(companion), PS1_SHA256, PS1_PROMOTE)) throw new Error();
    let runtime = root;
    if (!fs.existsSync(path.win32.join(root, "node.exe"))) {
      const versions = path.win32.join(root, "versions");
      const entries = fs.readdirSync(versions, { withFileTypes: true });
      if (entries.length > 256) throw new Error();
      // Match the official launcher's date ordering. Resolve equal-date builds
      // deterministically by newest timestamp/name, never by filesystem order.
      const candidates = entries.filter(entry => entry.isDirectory() && /^\d{4}\.\d{1,2}\.\d{1,2}(-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/.test(entry.name));
      const date = (name: string) => { const [y, m, d] = name.split("-")[0].split(".").map(Number); return y * 10000 + m * 100 + d; };
      candidates.sort((a, b) => date(b.name) - date(a.name) || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
      if (!candidates[0]) throw new Error();
      runtime = path.win32.join(versions, candidates[0].name);
    }
    const command = path.win32.join(runtime, "node.exe"), script = path.win32.join(runtime, "index.js");
    for (const target of [command, script]) if (!fs.statSync(target).isFile()) throw new Error();
    const childEnv: NodeJS.ProcessEnv = { ...env, CURSOR_INVOKED_AS: path.win32.basename(file) };
    if (!childEnv.NODE_COMPILE_CACHE && childEnv.LOCALAPPDATA) childEnv.NODE_COMPILE_CACHE = path.win32.join(childEnv.LOCALAPPDATA, "cursor-compile-cache");
    return { command, args: [script, ...args], env: childEnv, identityFiles: [companion, command, script], launcherEngine: "cursor" };
  } catch { throw new Error("cli_shim_unsupported"); }
}
