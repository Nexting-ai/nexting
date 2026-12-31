const SHELL = /(?:^|[\\/])(?:(?:ba|da|k|z)?sh|pwsh|powershell|cmd)(?:\.exe)?$/i;
const RUN_SCRIPT = /^(?:-[a-z]*c|-command|\/c)$/i;

/** Codex records a command either as text or as argv. Show the script a shell
 * was asked to run, otherwise the quoted argv. Unknown shapes yield null.
 * Other programs have a `-c` too: `git -c key=value push` is not a script. */
export function codexShellCommand(command: unknown): string | null {
  if (typeof command === "string") return command;
  if (!Array.isArray(command) || !command.every((part): part is string => typeof part === "string")) return null;
  const flags = command.slice(1, -1);
  if (SHELL.test(command[0] ?? "") && RUN_SCRIPT.test(flags.at(-1) ?? "") && flags.every(flag => /^[-/]/.test(flag))) {
    return command.at(-1)!;
  }
  return command.map(part => (/^[\w./=:@%+-]+$/.test(part) ? part : `'${part.replace(/'/g, "'\\''")}'`)).join(" ");
}
