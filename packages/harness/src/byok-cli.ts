import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { BYOK_ENGINES, ByokError, ByokStore } from "./byok.js";

export const BYOK_HELP = [
  "  nexting-harness byok set <provider>/<account> [--base-url <url>]",
  "  nexting-harness byok list",
  "  nexting-harness byok bind <agent> <provider>/<account> [--model <model>]",
  "  nexting-harness byok unbind <agent>",
  "  nexting-harness byok remove <provider>/<account>",
  "  Agents: " + BYOK_ENGINES.join(", "),
].join("\n");

function readHiddenKey(): Promise<string> {
  if (!process.stdin.isTTY) throw new ByokError("byok_terminal_required");
  process.stderr.write("API key (hidden): ");
  const input = createInterface({
    input: process.stdin,
    output: new Writable({ write(_chunk, _encoding, done) { done(); } }),
    terminal: true,
    historySize: 0,
  });
  return new Promise((resolve, reject) => {
    const close = () => { process.stderr.write("\n"); reject(new ByokError("byok_input_cancelled")); };
    input.once("close", close);
    input.once("SIGINT", () => input.close());
    input.question("", key => {
      input.off("close", close);
      input.close();
      process.stderr.write("\n");
      resolve(key);
    });
  });
}

export async function runByokCommand(
  args: readonly string[],
  store: ByokStore,
  writeOut: (line: string) => void,
  writeErr: (line: string) => void,
  readKey: () => Promise<string> = readHiddenKey,
): Promise<number> {
  const [action, first, second, third, fourth, extra] = args;
  try {
    if (!action || action === "--help") { writeOut(BYOK_HELP); return 0; }
    if (action === "list" && !first) {
      writeOut(JSON.stringify({ keychain: store.available ? "available" : "unsupported", ...store.list() }, null, 2));
      return 0;
    }
    if (!store.available) throw new ByokError("byok_keychain_unsupported");
    if (action === "set" && first && !third && !second) store.set(first, await readKey());
    else if (action === "set" && first && second === "--base-url" && third && !fourth) store.set(first, await readKey(), third);
    else if (action === "bind" && first && second && !third) store.bind(first, second);
    else if (action === "bind" && first && second && third === "--model" && fourth && !extra) store.bind(first, second, fourth);
    else if (action === "unbind" && first && !second) store.unbind(first);
    else if (action === "remove" && first && !second) store.remove(first);
    else { writeErr(BYOK_HELP); return 2; }
    writeOut("BYOK configuration updated");
    return 0;
  } catch (error) {
    writeErr(error instanceof ByokError ? error.message : "byok_state_unavailable");
    return 1;
  }
}
