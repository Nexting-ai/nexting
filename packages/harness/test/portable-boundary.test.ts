// The portable part of the core must stay loadable anywhere: nothing in it may import from outside its folder,
// from Node, or from a package, and it must not reach for the process or the file system.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "portable");

test("portable files import only their siblings and use nothing of the host", () => {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts"));
  expect(files.sort()).toEqual([
    "agent-facts.ts",
    "agent-perception.ts",
    "attribution.ts",
    "blind-eval.ts",
    "case-redactor.ts",
    "consent.ts",
    "decisions.ts",
    "engines.ts",
    "estimate.ts",
    "events.ts",
    "handoff.ts",
    "index.ts",
    "local-preference.ts",
    "session-cost.ts",
    "shadow-eval.ts",
    "stats-envelope.ts",
    "supervision.ts",
    "task-card.ts",
    "user-intent-handoff.ts",
    "user-intent-language.ts",
    "user-intent.ts",
  ]);
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    const specifiers = [...text.matchAll(/(?:from|import)\s+["']([^"']+)["']/g)].map((m) => m[1]);
    for (const spec of specifiers) expect(spec, `${file} imports ${spec}`).toMatch(/^\.\/[a-z-]+\.js$/);
    expect(text, file).not.toMatch(/\bprocess\.|\brequire\(|child_process|\.kill\(/);
  }
});
