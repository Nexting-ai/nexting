import { fstatSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import type { ChildProcess, SpawnOptions } from "node:child_process";

/** The synthetic Grok suites forbid native process creation. Permit only the
 * shipped kernel lock command, on the exact empty sentinel owned by this test.
 * No shell, engine executable, arbitrary fd or caller-selected lock path passes. */
export function taskOwnedServiceLockSpawn(
  serviceDirectory: () => string,
  actualSpawn: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess,
  platform: NodeJS.Platform = process.platform,
) {
  return (command: string, args?: readonly string[], options?: SpawnOptions): ChildProcess => {
    const reject = () => { throw new Error("unexpected_real_process_spawn"); };
    const expectedCommand = platform === "darwin" ? "/usr/bin/lockf" : platform === "linux" ? "/usr/bin/flock" : undefined;
    const expectedArgs = platform === "darwin" ? ["-s", "-t", "0", "3"] : ["-n", "3"];
    const stdio = options?.stdio;
    if (!expectedCommand || command !== expectedCommand || !Array.isArray(args) || JSON.stringify(args) !== JSON.stringify(expectedArgs)
      || !options || Object.getPrototypeOf(options) !== Object.prototype || Object.keys(options).sort().join(",") !== "stdio,windowsHide"
      || options.windowsHide !== true || !Array.isArray(stdio) || stdio.length !== 4
      || stdio.slice(0, 3).some(value => value !== "ignore") || !Number.isSafeInteger(stdio[3]) || Number(stdio[3]) < 3) return reject();
    try {
      const directory = serviceDirectory();
      if (!directory || path.resolve(directory) !== directory) return reject();
      const sentinel = path.join(directory, ".nexting");
      for (const entry of [directory, sentinel]) {
        const info = lstatSync(entry);
        if (info.isSymbolicLink() || !info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.() || realpathSync(entry) !== entry) return reject();
      }
      const file = lstatSync(path.join(sentinel, "agent-control-service-owner.lock"));
      const descriptor = fstatSync(Number(stdio[3]));
      if (file.isSymbolicLink() || !file.isFile() || file.nlink !== 1 || file.size !== 0 || (file.mode & 0o077) !== 0 || file.uid !== process.getuid?.()
        || !descriptor.isFile() || descriptor.dev !== file.dev || descriptor.ino !== file.ino) return reject();
    } catch { return reject(); }
    return actualSpawn(command, args, options);
  };
}
