// vitest setupFile (runs in every worker before each test file): enforce the
// temp HOME, block + record fs writes under the real ~/.nexting / ~/.codex, and
// block + record any spawn of `security` (it prompts on the user's screen).
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { afterAll } from "vitest";

const realHome = process.env.NEXTING_TEST_REAL_HOME ?? os.userInfo().homedir;
const testHome = process.env.NEXTING_TEST_HOME;
const violationsDir = process.env.NEXTING_TEST_HOME_VIOLATIONS;
if (testHome) {
  process.env.HOME = testHome;
  // os.homedir() uses USERPROFILE on Windows; HOME alone leaves tests pointed
  // at the developer's live Codex account instead of the isolated fixture.
  if (process.platform === "win32") process.env.USERPROFILE = testHome;
}
if (path.resolve(os.homedir()) === path.resolve(realHome)) {
  throw new Error("real-home guard: HOME still points at the real home");
}

const protectedRoots = [".nexting", ".codex"].map((d) => path.join(realHome, d));
const GUARD = Symbol.for("nexting.realHomeGuard");
type Guarded = { [GUARD]?: string[] };
const state = globalThis as Guarded;

function toPath(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value instanceof URL) return value.protocol === "file:" ? value.pathname : null;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return null;
}

function protectedTarget(args: unknown[], positions: number[]): string | null {
  for (const i of positions) {
    const p = toPath(args[i]);
    if (!p) continue;
    const abs = path.resolve(p);
    for (const root of protectedRoots) {
      if (abs === root || abs.startsWith(root + path.sep)) return abs;
    }
  }
  return null;
}

function record(op: string, target: string): Error {
  const stack = (new Error().stack ?? "").split("\n").slice(3, 9).join("\n");
  const line = `${op} ${target}\n${stack}`;
  (state[GUARD] ??= []).push(line);
  if (violationsDir) {
    try {
      fs.writeFileSync(
        path.join(violationsDir, `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`),
        line,
      );
    } catch {
      /* best effort; the afterAll hook still fails this file */
    }
  }
  return Object.assign(new Error(`real-home guard blocked ${op} ${target}`), { code: "EACCES" });
}

const isWriteFlag = (flags: unknown) =>
  flags !== undefined && flags !== "r" && flags !== "rs" && flags !== "sr" && flags !== 0;

type AnyFn = (...args: unknown[]) => unknown;
const FIRST = [0];
const BOTH = [0, 1];
const SECOND = [1];
const ops: Array<[string, number[]]> = [
  ["writeFile", FIRST], ["appendFile", FIRST], ["mkdir", FIRST], ["mkdtemp", FIRST],
  ["rm", FIRST], ["rmdir", FIRST], ["unlink", FIRST], ["rename", BOTH],
  ["copyFile", SECOND], ["cp", SECOND], ["chmod", FIRST], ["lchmod", FIRST],
  ["chown", FIRST], ["symlink", SECOND], ["link", SECOND], ["truncate", FIRST],
  ["utimes", FIRST], ["open", FIRST],
];

if (!state[GUARD]) {
  state[GUARD] = [];
  const target = fs as unknown as Record<string, AnyFn>;
  const promises = fs.promises as unknown as Record<string, AnyFn>;
  const blocked = (name: string, args: unknown[], positions: number[]) => {
    if (name === "open" && !isWriteFlag(args[1])) return null;
    return protectedTarget(args, positions);
  };
  for (const [name, positions] of ops) {
    const sync = target[`${name}Sync`];
    if (typeof sync === "function") {
      target[`${name}Sync`] = function (this: unknown, ...args: unknown[]) {
        const hit = blocked(name, args, positions);
        if (hit) throw record(`${name}Sync`, hit);
        return sync.apply(this, args);
      };
    }
    const cb = target[name];
    if (typeof cb === "function") {
      target[name] = function (this: unknown, ...args: unknown[]) {
        const hit = blocked(name, args, positions);
        if (hit) {
          const err = record(name, hit);
          const callback = args[args.length - 1];
          if (typeof callback === "function") {
            process.nextTick(() => (callback as AnyFn)(err));
            return undefined;
          }
          throw err;
        }
        return cb.apply(this, args);
      };
    }
    const p = promises[name];
    if (typeof p === "function") {
      promises[name] = function (this: unknown, ...args: unknown[]) {
        const hit = blocked(name, args, positions);
        if (hit) return Promise.reject(record(`promises.${name}`, hit));
        return p.apply(this, args);
      };
    }
  }
  const createWriteStream = target.createWriteStream;
  target.createWriteStream = function (this: unknown, ...args: unknown[]) {
    const hit = protectedTarget(args, FIRST);
    if (hit) throw record("createWriteStream", hit);
    return createWriteStream.apply(this, args);
  };
  // child_process: refuse `security` however it is reached.
  const cp = childProcess as unknown as Record<string, AnyFn>;
  const commandOf = (name: string, args: unknown[]): string | null => {
    const first = args[0];
    if (typeof first !== "string") return null;
    // exec / execSync take a shell command line.
    const cmd = name === "exec" || name === "execSync" ? first.trim().split(/\s+/)[0] ?? "" : first;
    return path.basename(cmd);
  };
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"]) {
    const original = cp[name];
    if (typeof original !== "function") continue;
    const check = (args: unknown[]) => {
      if (commandOf(name, args) !== "security") return;
      const sub = Array.isArray(args[1]) ? String(args[1][0] ?? "") : "";
      throw record(`child_process.${name}`, `security ${sub}`);
    };
    const wrapped = function (this: unknown, ...args: unknown[]) {
      check(args);
      return original.apply(this, args);
    } as AnyFn & { [promisify.custom]?: AnyFn };
    // execFile / exec carry a custom promisified form ({stdout, stderr});
    // keep it, guarded, so util.promisify callers behave exactly as before.
    const custom = (original as AnyFn & { [promisify.custom]?: AnyFn })[promisify.custom];
    if (typeof custom === "function") {
      wrapped[promisify.custom] = function (this: unknown, ...args: unknown[]) {
        try {
          check(args);
        } catch (error) {
          return Promise.reject(error);
        }
        return custom.apply(this, args);
      };
    }
    cp[name] = wrapped;
  }
  syncBuiltinESMExports();
}

afterAll(() => {
  const hits = state[GUARD] ?? [];
  if (hits.length === 0) return;
  const lines = hits.splice(0);
  throw new Error(`real-home guard: this file touched the real home:\n${lines.join("\n")}`);
});
