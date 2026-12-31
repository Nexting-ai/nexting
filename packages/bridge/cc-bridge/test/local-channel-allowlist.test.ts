import { describe, expect, it } from "vitest";
import { codexThreadPolicy } from "../src/engine/codex-adapter.js";
import { sanitizeLocalCommand } from "../src/local-channel/allowlist.js";

const accepted = (msg: Record<string, unknown>) => {
  const result = sanitizeLocalCommand(msg);
  if (!result.ok) throw new Error(result.error);
  return result.msg;
};

describe("local channel approval mode", () => {
  it.each(["cc_create_turn", "cc_send"])("%s always asks on request", (type) => {
    for (const mode of [undefined, "never"]) {
      const msg = accepted({ type, sessionId: "s", ...(mode ? { approvalMode: mode } : {}) });
      expect(msg.approvalMode).toBe("on-request");
      expect(codexThreadPolicy(msg.approvalMode as string)).toEqual({
        approvalPolicy: "on-request", sandbox: "workspace-write",
      });
    }
  });

  it("adds no mode to commands that do not start a turn", () => {
    expect(accepted({ type: "cc_interrupt", sessionId: "s", approvalMode: "never" })).not.toHaveProperty("approvalMode");
  });

  it("strips other mode fields and replaces the caller's origin", () => {
    const msg = accepted({ type: "cc_send", sessionId: "s", permissionMode: "auto", localOrigin: "other" });
    expect(msg).not.toHaveProperty("permissionMode");
    expect(msg.localOrigin).toBe("nexting-shell");
  });
});
