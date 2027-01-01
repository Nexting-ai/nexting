import { describe, expect, it } from "vitest";
import {
  classifyOfficialTuiSurface,
  injectIntoHostTerminal,
  officialTuiComposerDraft,
} from "../src/host-terminal-inject.js";

const RULE = "─".repeat(40);
const HINTS = [
  "Send a message to try again",
  "Resend your message to try again",
  "Once fixed, send a message",
  "Once fixed, resend your message",
  "Run /rewind to go back",
];

/** Claude Code after a reply fails: the empty composer shows a faint hint,
 * which a plain-text screen dump cannot tell apart from typed text. */
function stalledScreen(composer: string, reply = "⏺ Checking now.\n\n"): string {
  return [
    "❯ check the build",
    "",
    `${reply}∷ API Error: The response stopped arriving. The response above may be incomplete.`,
    "",
    RULE,
    `❯ ${composer}`,
    RULE,
    "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
  ].join("\n");
}

function send(screen: string, hostApp: "Ghostty" | "iTerm2") {
  const typed: string[] = [];
  const result = injectIntoHostTerminal({
    text: "continue",
    sessionId: "11111111-2222-4333-8444-555555555555",
    pid: 4242,
    hostApp,
    resolveTty: () => "/dev/ttys999",
    listTerminals: () => [{ id: "surface-1", name: "claude", cwd: "/work" }],
    probeSurface: () => "surface-1",
    fingerprints: [],
    dumpScreen: () => screen,
    run: (script) => void typed.push(script),
    runJs: (script) => {
      typed.push(script);
      return "";
    },
    prove: () => ({ status: "delivered", proof: "cli-jsonl" }),
  });
  return { result, typed };
}

describe("composer hint after a stalled reply", () => {
  it.each(HINTS)("treats %j as an empty composer", (hint) => {
    expect(classifyOfficialTuiSurface(stalledScreen(hint))).not.toBe("dirty");
    expect(officialTuiComposerDraft(stalledScreen(hint))).toBeNull();
  });

  it("does not mistake the previous turn for a draft when no reply was shown", () => {
    const screen = stalledScreen(HINTS[0]!, "");
    expect(classifyOfficialTuiSurface(screen)).not.toBe("dirty");
    expect(officialTuiComposerDraft(screen)).toBeNull();
  });

  it.each(["Ghostty", "iTerm2"] as const)("delivers a phone send in %s", (app) => {
    const { result, typed } = send(stalledScreen(HINTS[0]!), app);
    expect(result.status).toBe("delivered");
    expect(typed).toHaveLength(1);
    expect(typed[0]).toContain("continue");
  });

  it.each(["Ghostty", "iTerm2"] as const)("still protects a real draft in %s", (app) => {
    const drafts = [
      "half a thought",
      `${HINTS[0]} with the logs`,
      `${HINTS[0]}\n  with the logs`,
      `${HINTS[0]}\n\n  with the logs`,
    ];
    for (const draft of drafts) {
      const { result, typed } = send(stalledScreen(draft), app);
      expect(result).toEqual({ status: "miss", reason: "composer-dirty", typed: false });
      expect(typed).toHaveLength(0);
    }
  });
});
