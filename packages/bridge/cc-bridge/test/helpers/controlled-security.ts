// Controlled stand-in for /usr/bin/security (the same shape as the fake in
// test/e2e-key-persistence.test.ts), keyed per Keychain item so identity,
// catalog, anchor and legacy per-session CEK items stay separate. It is run as
// `node <script> <security args…>` through the stores' `securityCommand` /
// `securityCommandArgs` seam. Tests never spawn the real `security`.
import fs from "node:fs";
import path from "node:path";

/** `argv` is the real process argv; `command` is what `security` executes
 *  (for `security -i`, the command line read from stdin). */
export type SecurityInvocation = {
  argv: string[];
  stdin: string;
  command: string[];
};

export type ControlledSecurity = {
  command: string;
  commandArgs: string[];
  modeFile: string;
  invocations(): SecurityInvocation[];
  items(): Record<string, string>;
  item(service: string, account: string): string | undefined;
  setItem(service: string, account: string, value: string): void;
};

/** Source shared by the fakes, mirroring the real tool (macOS 27, measured):
 *  - `security -i` runs the first stdin line cut at its 4 KiB buffer, splits
 *    arguments on blanks, reads `\\` and `\"` inside "…" and takes '…' literally;
 *  - `find-generic-password -w` prints printable ASCII as is and anything else
 *    as hex, followed by one newline. */
export const SECURITY_TOOL_SEMANTICS = String.raw`
function printPassword(value) {
  process.stdout.write((/^[\x20-\x7e]*$/.test(value) ? value : Buffer.from(value, "utf8").toString("hex")) + "\n");
}
function interactiveCommand(stdin) {
  const line = Buffer.from(stdin.split("\n")[0] ?? "", "utf8").subarray(0, 4095).toString("utf8");
  const args = [];
  let current = null;
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote === '"') {
      if (char === "\\" && index + 1 < line.length) current += line[++index];
      else if (char === '"') quote = null;
      else current += char;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
      continue;
    }
    if (char === " " || char === "\t") {
      if (current !== null) args.push(current);
      current = null;
      continue;
    }
    current ??= "";
    if (char === '"' || char === "'") quote = char;
    else current += char;
  }
  if (current !== null) args.push(current);
  return args;
}
`;

/** Per-test bound for tests that drive stores through this fake.
 *
 *  Every Keychain operation spawns a fresh `node` process, so such a test's
 *  time is almost entirely process startup: (number of `security` calls the
 *  code under test makes) × (one Node boot). The tests here make up to ~200
 *  calls. One boot measured ≈20 ms on Node 22 and ≈45 ms on Node 26 (≈33 ms
 *  for the official build; Homebrew's shared-library build loads slower), and
 *  parallel Vitest workers stretch it further. The 5 s default therefore
 *  measures the runtime's startup, not the code under test. The real
 *  `/usr/bin/security` starts in a few milliseconds. This bound still fails
 *  a test that hangs. */
export const CONTROLLED_SECURITY_TEST_TIMEOUT_MS = 30_000;

/** Item key used by the fake: `<service>\u0000<account>`. */
const itemKey = (service: string, account: string): string =>
  `${service}\u0000${account}`;

export function controlledSecurity(directory: string): ControlledSecurity {
  const script = path.join(directory, "controlled-security.mjs");
  const stateFile = path.join(directory, "security-items.json");
  const modeFile = path.join(directory, "security-mode.txt");
  const invocationFile = path.join(directory, "security-invocations.jsonl");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
const processArgv = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
// Like the real tool, \`security -i\` executes the command line it reads.
${SECURITY_TOOL_SEMANTICS}
const argv = processArgv[0] === "-i" ? interactiveCommand(stdin) : processArgv;
fs.appendFileSync(${JSON.stringify(invocationFile)}, JSON.stringify({ argv: processArgv, stdin, command: argv }) + "\\n");
const flag = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : undefined;
};
const service = flag("-s");
const account = flag("-a");
const items = fs.existsSync(${JSON.stringify(stateFile)})
  ? JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"))
  : {};
const mode = fs.existsSync(${JSON.stringify(modeFile)})
  ? fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim()
  : "normal";
const notFound = () => {
  process.stderr.write("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\\n");
  process.exit(44);
};
const match = () =>
  Object.keys(items).find((key) => {
    const [s, a] = key.split("\\u0000");
    return s === service && (account === undefined || a === account);
  });
if (argv[0] === "find-generic-password") {
  if (mode === "denied") {
    process.stderr.write("security: User interaction is not allowed.\\n");
    process.exit(36);
  }
  const key = match();
  if (key === undefined) notFound();
  printPassword(items[key]);
  process.exit(0);
}
if (argv[0] === "add-generic-password") {
  if (mode === "write-denied") {
    process.stderr.write("security: write denied\\n");
    process.exit(36);
  }
  // Real \`security\`: \`-X hex\` stores the bytes; \`-w value\` stores value;
  // a trailing \`-w\` prompts twice on stdin, finds the "retype" empty, and
  // stores an EMPTY password while exiting 0.
  const hex = flag("-X");
  const wIndex = argv.indexOf("-w");
  const value = hex !== undefined
    ? Buffer.from(hex, "hex").toString("utf8")
    : wIndex >= 0 && wIndex + 1 < argv.length ? argv[wIndex + 1] : "";
  // "write-empty": a tool that reports success but keeps nothing.
  items[service + "\\u0000" + (account ?? "")] = mode === "write-empty" ? "" : value;
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(items));
  process.exit(0);
}
if (argv[0] === "delete-generic-password") {
  if (mode === "delete-always-succeeds") process.exit(0);
  if (mode === "delete-denied") {
    process.stderr.write("security: delete denied\\n");
    process.exit(36);
  }
  const key = match();
  if (key === undefined) notFound();
  delete items[key];
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(items));
  process.exit(0);
}
process.stderr.write("unexpected controlled security command\\n");
process.exit(2);
`,
    { mode: 0o600 },
  );
  const items = (): Record<string, string> =>
    fs.existsSync(stateFile)
      ? (JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, string>)
      : {};
  return {
    command: process.execPath,
    commandArgs: [script],
    modeFile,
    invocations: () =>
      fs.existsSync(invocationFile)
        ? fs
            .readFileSync(invocationFile, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as SecurityInvocation)
        : [],
    items,
    item: (service, account) => items()[itemKey(service, account)],
    setItem: (service, account, value) => {
      fs.writeFileSync(
        stateFile,
        JSON.stringify({ ...items(), [itemKey(service, account)]: value }),
      );
    },
  };
}
