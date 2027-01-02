import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  attributeShellChanges, DEFAULT_CACHE_TTL_MS, extractApplyPatchFiles, extractShellWriteTargets, filterHumanMessage,
  readNativeSession, readNativeSessionCard, runHarnessCli, SessionSnapshotStore, type SessionCard,
} from "../src/index.js";
import { newSpan, spansToEvents } from "../src/native/common.js";

test("native projection attaches sidebar links once and leaves a final open turn unfinished", () => {
  const first = newSpan(true, 1, "one");
  first.synthetic = true;
  first.lastModelAt = 50;
  first.pullRequests.add("local");
  const second = newSpan(true, 10, "two");
  second.endedAt = 11;
  const last = newSpan(true, 14);
  const events = spansToEvents("s", [first, second, last], new Set(["sidebar"]));
  expect(events.map(event => event.type)).toEqual([
    "turn_started", "turn_completed", "turn_started", "turn_completed", "turn_started",
  ]);
  expect(events[0]).toMatchObject({ synthetic: true, turnId: "one" });
  expect(events[1]).toMatchObject({ at: 10, turnId: "one", linkedPullRequests: ["sidebar", "local"] });
  expect(events[1]).not.toHaveProperty("contextTokens");
  expect(events[3]).toMatchObject({ turnId: "two", linkedPullRequests: [] });
  expect(events[4]).not.toHaveProperty("turnId");
});

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "native");
const CLAUDE = path.join(FIXTURES, "claude-code", "4b1f0c2e-7d3a-4e5b-9c6d-1a2b3c4d5e6f.jsonl");
const CODEX_CLI = path.join(FIXTURES, "codex", "rollout-2026-11-21T09-00-00-019a3c5e-2b4d-7e6f-8a9b-0c1d2e3f4a5b.jsonl");
const CODEX_DESKTOP = path.join(FIXTURES, "codex", "rollout-2026-11-22T14-00-00-019a3d6f-3c5e-7f70-9bac-1d2e3f4a5b6c.jsonl");
const FIXTURE_FILES = [["Claude Code", CLAUDE], ["Codex CLI", CODEX_CLI], ["Codex desktop", CODEX_DESKTOP]] as const;

type Golden = Omit<SessionCard, "lastActivityAt"> & { lastActivityAt: string };
const golden = (file: string): Golden => JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, ".card.json"), "utf8"));
const asGolden = (card: SessionCard | null) => card && { ...card, lastActivityAt: new Date(card.lastActivityAt).toISOString() };
const readCard = (file: string, now: number) => readNativeSessionCard(file, { computerId: "demo-mac", now: () => now });

const tmpDirs: string[] = [];
afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
function withAppended(file: string, records: readonly unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-fixture-"));
  tmpDirs.push(dir);
  const copy = path.join(dir, path.basename(file));
  fs.writeFileSync(copy, fs.readFileSync(file, "utf8") + records.map(r => JSON.stringify(r)).join("\n") + "\n");
  return copy;
}

describe("A1 card fields from native records", () => {
  test.each(FIXTURE_FILES)("A1 %s record yields the golden card", async (_name, file) => {
    const expected = golden(file);
    const card = await readCard(file, Date.parse(expected.lastActivityAt) + 60_000);
    expect(asGolden(card)).toEqual(expected);
  });

  test.each(FIXTURE_FILES)("A1 %s seed and events replay through SessionSnapshotStore", async (_name, file) => {
    const expected = golden(file), now = Date.parse(expected.lastActivityAt) + 60_000;
    const read = await readNativeSession(file, { computerId: "demo-mac" });
    const store = new SessionSnapshotStore({ now: () => now });
    store.register(read.seed, read.firstAt);
    for (const event of read.events) store.apply(event);
    expect(asGolden(store.get(read.seed.sessionId) ?? null)).toEqual(expected);
    expect(read.turns.filter(t => t.human)).toHaveLength(expected.turnCount);
  });

  test("A1 a still-running last turn stays working and counts its prompt", async () => {
    const file = withAppended(CLAUDE, [
      { type: "user", isSidechain: false, cwd: "/work/demo-repo", sessionId: "4b1f0c2e-7d3a-4e5b-9c6d-1a2b3c4d5e6f", uuid: "running-1", timestamp: "2026-11-20T11:00:00.000Z", message: { role: "user", content: "Now add jitter to the retry delay" }, origin: { kind: "human" } },
      { type: "api-request", sessionId: "4b1f0c2e-7d3a-4e5b-9c6d-1a2b3c4d5e6f", timestamp: "2026-11-20T11:00:01.000Z", querySource: "repl_main_thread" },
      { type: "assistant", isSidechain: false, cwd: "/work/demo-repo", uuid: "running-2", timestamp: "2026-11-20T11:00:05.000Z", message: { role: "assistant", model: "claude-demo", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_run", name: "Read", input: { file_path: "/work/demo-repo/src/retry.ts" } }], usage: { input_tokens: 2, cache_read_input_tokens: 1200, cache_creation_input_tokens: 40 } } },
    ]);
    const card = await readCard(file, Date.parse("2026-11-20T11:00:30.000Z"));
    expect(card).toMatchObject({ lifecycle: "working", activeTurnId: "running-1", turnCount: 4, lastHumanMessage: "Now add jitter to the retry delay" });
  });
});

describe("A2 last human message keeps only real human words", () => {
  const humanTurnCases = new Set(["image-only prompt", "image-only message"]);
  const cases = (engine: string, file: string) => Object.entries(
    JSON.parse(fs.readFileSync(path.join(FIXTURES, engine, "noise-cases.json"), "utf8")) as Record<string, unknown[]>,
  ).map(([category, records]) => [category, file, records] as const);

  test.each([...cases("claude-code", CLAUDE), ...cases("codex", CODEX_CLI)])("A2 %s is not taken as the human message", async (category, file, records) => {
    const expected = golden(file);
    const card = await readCard(withAppended(file, records), Date.parse(expected.lastActivityAt));
    expect(card?.lastHumanMessage).toBe(expected.lastHumanMessage);
    expect(card?.turnCount).toBe(expected.turnCount + (humanTurnCases.has(category) ? 1 : 0));
  });

  test("A2 base fixtures interleave noise before and after the real words", async () => {
    const cc = await readCard(CLAUDE, 0), cli = await readCard(CODEX_CLI, 0), desktop = await readCard(CODEX_DESKTOP, 0);
    expect([cc?.lastHumanMessage, cli?.lastHumanMessage, desktop?.lastHumanMessage]).toEqual([
      "The settings page overflows on narrow windows, fix it", "Also cover the signup route", "Make the header sticky on scroll",
    ]);
  });

  test("A2 noise patterns cover engine-injected wrappers", () => {
    for (const noisy of [
      "<task-notification><status>completed</status></task-notification>", "<bash-stdout>ok</bash-stdout>",
      "<environment_context><cwd>/work/x</cwd></environment_context>", "<user_instructions>be brief</user_instructions>",
      "# AGENTS.md instructions for /work/x\n<INSTRUCTIONS>use pnpm</INSTRUCTIONS>", "<turn_aborted>interrupted</turn_aborted>",
      "Base directory for this skill: /work/skills/x", "This session is being continued from a previous conversation that ran out of context.",
      "[Request interrupted by user for tool use]", "<heartbeat>check CI</heartbeat>",
    ]) expect(filterHumanMessage(noisy)).toBeNull();
    expect(filterHumanMessage("Please update the environment context docs")).toBe("Please update the environment context docs");
  });
});

describe("A3 touched files and shell attribution", () => {
  test("A3 editing tools always count; rejected edits and read-only shell commands do not", async () => {
    const cc = await readCard(CLAUDE, 0);
    expect(cc?.touchedFiles).toContain("/work/demo-repo/src/retry.ts");
    expect(cc?.touchedFiles).toContain("/work/demo-repo/src/settings.css");
    expect(cc?.touchedFiles).not.toContain("/work/demo-repo/src/legacy.ts");
    const cli = await readCard(CODEX_CLI, 0);
    expect(cli?.touchedFiles).not.toContain("/work/demo-api/src");
  });

  test.each([
    ["sed -i '' 's/a/b/' src/a.ts src/b.ts", ["/w/src/a.ts", "/w/src/b.ts"]],
    ["sed -i.bak -e 's/a/b/' conf.ini", ["/w/conf.ini"]],
    ["perl -pi -e 's/a/b/' lib/x.pl", ["/w/lib/x.pl"]],
    ["echo hi > out.txt && echo again >> /tmp/abs.log", ["/w/out.txt", "/tmp/abs.log"]],
    ["npm test 2>&1 | tee -a logs/test.log", ["/w/logs/test.log"]],
    ["mv old.ts new.ts", ["/w/old.ts", "/w/new.ts"]],
    ["cp -r template/ dist/site", ["/w/dist/site"]],
    ["rm -f build/a.js build/b.js && touch .stamp", ["/w/build/a.js", "/w/build/b.js", "/w/.stamp"]],
    ["cd pkg && git mv a.md b.md", ["/w/pkg/a.md", "/w/pkg/b.md"]],
    ["cat > notes.md <<'EOF'\nrm -rf everything\n> not-a-file\nEOF\necho done", ["/w/notes.md"]],
    ["rg -n foo src > /dev/null 2>&1; cat src/a.ts; ls", []],
    ["echo $X > \"$OUT\"; rm -rf ./*.tmp", []],
  ])("A3 shell write targets: %s", (command, expected) => {
    expect(extractShellWriteTargets(command, "/w").sort()).toEqual([...expected].sort());
  });

  test("A3 apply_patch headers name every edited file", () => {
    expect(extractApplyPatchFiles("*** Begin Patch\n*** Add File: a.ts\n+x\n*** Update File: /abs/b.ts\n*** Move to: c.ts\n*** Delete File: d.ts\n*** End Patch", "/w"))
      .toEqual(["/w/a.ts", "/abs/b.ts", "/w/c.ts", "/w/d.ts"]);
  });

  const T = 1_000_000;
  test("A3 directory changes go to the only session working there, otherwise stay ambiguous", () => {
    const base = { sessionId: "s1", workspaceDir: "/work/app", turnStart: T, turnEnd: T + 60_000, explicitFiles: ["src/named.ts"] };
    expect(attributeShellChanges({ ...base, changedFiles: ["src/a.ts", "/work/other/x.ts"], concurrentSessions: [] }))
      .toEqual({ attributed: ["/work/app/src/named.ts", "/work/app/src/a.ts"], ambiguous: [] });
    const concurrent = [
      { sessionId: "s3", workspaceDir: "/work/app", activeFrom: T + 30_000, activeTo: T + 90_000 },
      { sessionId: "s2", workspaceDir: "/work/app/src", activeFrom: T - 10_000, activeTo: T + 10_000 },
      { sessionId: "s4", workspaceDir: "/work/app", activeFrom: T + 120_000, activeTo: T + 180_000 },
      { sessionId: "s5", workspaceDir: "/work/app", activeFrom: T, activeTo: T + 60_000, explicitFiles: ["docs/owned.md"] },
    ];
    expect(attributeShellChanges({ ...base, changedFiles: ["src/a.ts", "README.md", "src/named.ts", "docs/owned.md"], concurrentSessions: concurrent })).toEqual({
      attributed: ["/work/app/src/named.ts"],
      ambiguous: [
        { path: "/work/app/src/a.ts", candidateSessionIds: ["s1", "s2", "s3", "s5"] },
        { path: "/work/app/README.md", candidateSessionIds: ["s1", "s3", "s5"] },
      ],
    });
  });

  test("A3 ambiguous files surface on the card until a later turn claims them", () => {
    const store = new SessionSnapshotStore({ now: () => T });
    store.register({ sessionId: "s1", engine: "cc", computerId: "m", workspaceDir: "/work/app" }, T);
    store.apply({ type: "turn_completed", sessionId: "s1", at: T + 1, toolEditedFiles: ["/work/app/a.ts"],
      ambiguousFiles: [{ path: "/work/app/b.ts", candidateSessionIds: ["s2", "s1"] }] });
    expect(store.get("s1")).toMatchObject({ touchedFiles: ["/work/app/a.ts"], ambiguousFiles: [{ path: "/work/app/b.ts", candidateSessionIds: ["s1", "s2"] }] });
    store.apply({ type: "turn_completed", sessionId: "s1", at: T + 2, ambiguousFiles: [{ path: "/work/app/b.ts", candidateSessionIds: ["s3"] }] });
    expect(store.get("s1")?.ambiguousFiles).toEqual([{ path: "/work/app/b.ts", candidateSessionIds: ["s1", "s2", "s3"] }]);
    store.apply({ type: "turn_completed", sessionId: "s1", at: T + 3, toolEditedFiles: ["/work/app/b.ts"] });
    expect(store.get("s1")).not.toHaveProperty("ambiguousFiles");
  });
});

describe("A4 prompt cache warmth from the last model activity", () => {
  test.each(FIXTURE_FILES)("A4 %s is hot right after use and cold once the TTL expires", async (_name, file) => {
    const last = Date.parse(golden(file).lastActivityAt);
    expect((await readCard(file, last + 5 * 60_000))?.cacheState).toBe("hot");
    expect((await readCard(file, last + DEFAULT_CACHE_TTL_MS))?.cacheState).toBe("hot");
    expect((await readCard(file, last + DEFAULT_CACHE_TTL_MS + 1))?.cacheState).toBe("cold");
  });

  test("A4 idle compaction and background notifications do not fake human activity but model calls keep the cache warm", async () => {
    const card = await readCard(CLAUDE, 0);
    expect(card?.lastActivityAt).toBe(Date.parse("2026-11-20T10:25:10.000Z"));
  });
});

test("snapshot CLI prints cards read-only from given roots", async () => {
  const lines: string[] = [];
  const code = await runHarnessCli(["snapshot", "--limit", "5", "--computer-id", "demo-mac", "--json", "--no-test-registry", "--claude-root", FIXTURES, "--codex-root", path.join(FIXTURES, "codex")], {}, l => lines.push(l), () => {});
  expect(code).toBe(0);
  const cards = JSON.parse(lines.join("\n")) as SessionCard[];
  expect(cards.map(c => c.sessionId).sort()).toEqual([golden(CODEX_CLI).sessionId, golden(CODEX_DESKTOP).sessionId, golden(CLAUDE).sessionId].sort());
});
