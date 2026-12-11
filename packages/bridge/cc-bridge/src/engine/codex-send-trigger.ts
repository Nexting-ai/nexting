// Mint an empty Desktop thread (`codex://new?path=…`), isolated so this
// (inherently fragile, focus-dependent) trigger can be swapped. The deeplink
// does not carry the user prompt — that is injected after we have a
// conversationId. Return (key code 36) only commits the empty new thread.
// Opt out with NEXTING_CODEX_SEND_TRIGGER=none. Codex-only.
// Apple Events go through signed Nexting `--ghostty-ctl`, never PATH node
// osascript (that re-prompts "node wants to control Codex").

import { runGhosttyCtl } from "../ghostty-ctl.js";

export type TriggerRun = (cmd: string, args: string[]) => void | Promise<void>;

export type SendTriggerDeps = {
  /** Signed Nexting helper runner. There is deliberately no PATH-osascript
   * runner seam: the bridge node process must never spawn osascript. */
  runCtl?: (kind: "osascript" | "key-return", script?: string) => string;
  /** Injected environment (defaults to process.env). */
  env?: Record<string, string | undefined>;
};

/** Build the `codex://new` deeplink that opens a blank Desktop thread in `cwd`.
 * The user message is injected later via follower submit — do not bake it here. */
export function buildNewThreadUrl(cwd: string): string {
  return `codex://new?path=${encodeURIComponent(cwd)}`;
}

/** Focus Codex.app; the helper's `key-return` then commits the empty thread. */
export const CODEX_ACTIVATE_APPLESCRIPT = 'tell application "Codex" to activate\ndelay 0.2';

/** Fire the send-trigger. No-op (returns false) when disabled via
 * NEXTING_CODEX_SEND_TRIGGER=none; otherwise activates Codex and presses
 * Return through signed Nexting `--ghostty-ctl`. */
export function sendTrigger(deps: SendTriggerDeps = {}): boolean {
  const env = deps.env ?? process.env;
  if (env.NEXTING_CODEX_SEND_TRIGGER === "none") return false;
  const ctl = deps.runCtl ?? runGhosttyCtl;
  ctl("osascript", CODEX_ACTIVATE_APPLESCRIPT);
  ctl("key-return");
  return true;
}
