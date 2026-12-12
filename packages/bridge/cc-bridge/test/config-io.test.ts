import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readJsonConfigSync, writeJsonConfigSync } from "../src/config-io.js";

it("reads a Windows PowerShell UTF-8 config and reopens its atomic replacement", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge config "));
  try {
    const file = join(dir, "pi-bridge.json");
    if (process.platform === "win32") {
      execFileSync("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-Command",
        `Set-Content -LiteralPath $env:BRIDGE_TEST_FILE -Encoding UTF8 -Value '{"engine":"pi"}' -ErrorAction Stop`,
      ], { env: { ...process.env, BRIDGE_TEST_FILE: file }, timeout: 15_000 });
    } else {
      writeFileSync(file, '\uFEFF{"engine":"pi"}\r\n');
    }
    expect(readFileSync(file, "utf8").charCodeAt(0)).toBe(0xfeff);
    expect(readJsonConfigSync(file)).toEqual({ engine: "pi" });
    writeJsonConfigSync(file, { engine: "pi", revision: 2 });
    expect(readJsonConfigSync(file)).toEqual({ engine: "pi", revision: 2 });
    writeFileSync(file, "\uFEFF{");
    expect(() => readJsonConfigSync(file)).toThrow(SyntaxError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
