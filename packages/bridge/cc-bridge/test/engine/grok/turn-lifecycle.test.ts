import { describe, expect, it } from "vitest";
import {
  createGrokPromptTurns,
  grokWorkingTurnIds,
} from "../../../src/engine/grok/turn-lifecycle.js";
import { grokEventActivity } from "../../../src/engine/grok/event-phase.js";

const endedAt = "2026-09-05T21:18:50.212Z";

function terminal() {
  return grokEventActivity(JSON.stringify({ type: "turn_ended", ts: endedAt }));
}

describe("Grok turn lifecycle", () => {
  it("keeps a queued prompt pending when the previous TUI turn ends", () => {
    const turns = createGrokPromptTurns();
    const token = turns.begin("s");
    const input = {
      updateSessionIds: [],
      eventStates: { s: terminal() },
    };
    expect(grokWorkingTurnIds({
      ...input, promptSessionIds: turns.sessionIds(),
    })).toEqual(["s"]);
    turns.finish("s", token);
    expect(grokWorkingTurnIds({
      ...input, promptSessionIds: turns.sessionIds(),
    })).toEqual([]);
  });

  it("an old request completion cannot retire a newer prompt token", () => {
    const turns = createGrokPromptTurns();
    const old = turns.begin("s");
    const next = turns.begin("s");
    expect(turns.finish("s", old)).toBe(false);
    expect(turns.sessionIds()).toEqual(["s"]);
    expect(turns.finish("s", next)).toBe(true);
    expect(turns.sessionIds()).toEqual([]);
  });

  it("keeps independent session prompts scoped to their own completion", () => {
    const turns = createGrokPromptTurns();
    const first = turns.begin("first");
    turns.begin("second");
    turns.finish("first", first);
    expect(turns.sessionIds()).toEqual(["second"]);
    expect(turns.size).toBe(1);
  });

  it("preserves official idle evidence over a stale updates working mark", () => {
    expect(grokWorkingTurnIds({
      promptSessionIds: [], updateSessionIds: ["s"],
      eventStates: { s: terminal() },
    })).toEqual([]);
  });

  it("keeps current official turns and legacy updates live", () => {
    expect(grokWorkingTurnIds({
      promptSessionIds: ["phone"], updateSessionIds: ["legacy"],
      eventStates: { tui: { activity: "working" }, idle: terminal() },
    })).toEqual(["phone", "legacy", "tui"]);
  });
});
