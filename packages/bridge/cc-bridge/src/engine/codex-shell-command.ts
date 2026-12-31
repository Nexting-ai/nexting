/** Codex records a command either as text or as argv. Show the script a shell
 * was asked to run, otherwise the quoted argv. Unknown shapes yield null. */
export function codexShellCommand(command: unknown): string | null {
  if (typeof command === "string") return command;
  if (!Array.isArray(command) || !command.every((part): part is string => typeof part === "string")) return null;
  const flag = command.findIndex(part => part === "-c" || part === "-lc");
  if (flag >= 0 && flag + 1 < command.length) return command[flag + 1]!;
  return command.map(part => (/^[\w./=:@%+-]+$/.test(part) ? part : `'${part.replace(/'/g, "'\\''")}'`)).join(" ");
}
