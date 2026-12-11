import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import * as harness from "../../src/index.js";

const tmpDirs: string[] = [];
afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe("T09 verify formatCacheRemaining and snapshot CLI output", () => {
  test("formats cold / <1m / Nm and displays cacheRemaining= in text snapshot output without breaking --json", async () => {
    const fmt = (harness as Record<string, unknown>).formatCacheRemaining as ((ms: number) => string) | undefined;
    expect(typeof fmt).toBe("function");
    expect(fmt!(0)).toBe("cold");
    expect(fmt!(-500)).toBe("cold");
    expect(fmt!(30_000)).toBe("<1m");
    expect(fmt!(125_000)).toBe("3m");

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "t09-snap-"));
    tmpDirs.push(root);
    const codexRoot = path.join(root, "sessions", "2024", "01", "01");
    fs.mkdirSync(codexRoot, { recursive: true });
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(codexRoot, "rollout-t09-sess.jsonl"),
      [
        JSON.stringify({ timestamp: nowIso, type: "session_meta", payload: { id: "t09-sess", cwd: "/work/t09" } }),
        JSON.stringify({ timestamp: nowIso, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "check snapshot cli" }] } }),
        JSON.stringify({ timestamp: nowIso, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000, output_tokens: 50 } } } }),
      ].join("\n"),
    );

    const textOut: string[] = [];
    const codeText = await harness.runHarnessCli(
      ["snapshot", "--codex-root", path.join(root, "sessions"), "--claude-root", path.join(root, "empty-cc"), "--no-test-registry"],
      {},
      l => textOut.push(l),
      () => {},
    );
    expect(codeText).toBe(0);
    expect(textOut.join("\n")).toMatch(/cacheRemaining=(?:cold|<1m|\d+m)/);

    const jsonOut: string[] = [];
    const codeJson = await harness.runHarnessCli(
      ["snapshot", "--json", "--codex-root", path.join(root, "sessions"), "--claude-root", path.join(root, "empty-cc"), "--no-test-registry"],
      {},
      l => jsonOut.push(l),
      () => {},
    );
    expect(codeJson).toBe(0);
    const parsed = JSON.parse(jsonOut.join("\n"));
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
  });
});
