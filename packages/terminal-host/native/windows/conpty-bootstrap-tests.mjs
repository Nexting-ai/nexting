import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function testConptyBootstrap(root, vcvars) {
  const batch = "build-bootstrap-test.cmd";
  await writeFile(
    join(root, batch),
    [
      "@echo off",
      'call "%NEXTING_WINDOWS_VCVARS%" >nul',
      "if errorlevel 1 exit /b 1",
      'cd /d "%~dp0"',
      String.raw`cl.exe /nologo /std:c++17 /EHsc /W4 /WX /MT /I"clients\windows-remote-native\.deps" "clients\terminal-host\native\windows\bootstrap.test.cpp" /Fo"bootstrap-test.obj" /Fe"bootstrap-test.exe"`,
      "exit /b %errorlevel%",
      "",
    ].join("\r\n"),
  );
  const env = { ...process.env, NEXTING_WINDOWS_VCVARS: vcvars };
  const options = { cwd: root, env, encoding: "utf8", windowsHide: true };
  const build = spawnSync(join(process.env.SystemRoot, "System32/cmd.exe"), ["/d", "/c", batch], {
    ...options,
    timeout: 45_000,
  });
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stdout + build.stderr);

  const run = spawnSync(join(root, "bootstrap-test.exe"), [], { ...options, timeout: 5_000 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(run.stdout.trim(), "ConPTY bootstrap parsing and framing passed");
}
