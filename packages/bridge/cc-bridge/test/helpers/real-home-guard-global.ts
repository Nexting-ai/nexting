// vitest globalSetup: point HOME at a temp dir for every worker and fail the
// run if any worker recorded a write aimed at the real ~/.nexting / ~/.codex or
// spawned `security`. (The Keychain seam is swapped by vitest.config.ts alias.)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export default function setup(): () => void {
  // passwd home — independent of $HOME, so it is the REAL home even if the
  // caller already overrode HOME.
  const realHome = os.userInfo().homedir;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccb-test-home-"));
  const home = path.join(root, "home");
  const violations = path.join(root, "violations");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(violations, { recursive: true });
  // PATH backstop for subprocesses the in-process hook cannot see: a fake
  // `security` that records a violation and fails as "item not found" instead
  // of letting the real one prompt on the user's screen.
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, "security"),
    `#!/bin/sh\nprintf 'spawned security (PATH shim) %s\\n' "$1" > "${violations}/security-$$"\nexit 44\n`,
    { mode: 0o755 },
  );
  // The official Codex binary must never run under tests: a real
  // `codex app-server daemon start` detaches into this temp home and outlives
  // the run (one orphaned daemon per full suite). Every Codex resolver honours
  // NEXTING_CODEX_STANDALONE_BIN first, so point it at an always-unavailable
  // stub. Tests that exercise resolution pass their own env.
  const codexStub = path.join(bin, "codex-unavailable");
  fs.writeFileSync(codexStub, "#!/bin/sh\nexit 69\n", { mode: 0o755 });
  const previousCodexBin = process.env.NEXTING_CODEX_STANDALONE_BIN;
  process.env.NEXTING_CODEX_STANDALONE_BIN = codexStub;
  const previousEnv = Object.fromEntries(["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "NEXTING_TEST_HOME", "NEXTING_TEST_REAL_HOME", "NEXTING_TEST_HOME_VIOLATIONS"].map(key => [key, process.env[key]]));
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
  process.env.HOME = home;
  // Node's os.homedir() uses USERPROFILE on Windows; HOME alone leaves every
  // worker and inherited child pointed at the developer's live profile.
  if (process.platform === "win32") {
    process.env.USERPROFILE = home;
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    process.env.LOCALAPPDATA = path.join(home, "AppData", "Local");
    fs.mkdirSync(process.env.APPDATA, { recursive: true });
    fs.mkdirSync(process.env.LOCALAPPDATA, { recursive: true });
  }
  process.env.NEXTING_TEST_HOME = home;
  process.env.NEXTING_TEST_REAL_HOME = realHome;
  process.env.NEXTING_TEST_HOME_VIOLATIONS = violations;

  return () => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousCodexBin === undefined) delete process.env.NEXTING_CODEX_STANDALONE_BIN;
    else process.env.NEXTING_CODEX_STANDALONE_BIN = previousCodexBin;
    let records: string[] = [];
    try {
      records = fs
        .readdirSync(violations)
        .map((name) => fs.readFileSync(path.join(violations, name), "utf8"));
    } catch {
      /* nothing recorded */
    }
    fs.rmSync(root, { recursive: true, force: true });
    if (records.length > 0) {
      throw new Error(
        `tests tried to modify the real home (${realHome}):\n${records.join("\n")}`,
      );
    }
  };
}
