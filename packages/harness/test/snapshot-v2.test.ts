import fs from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { serialize, deserialize } from "node:v8";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  authorizedDispatchReader, DispatchDecisionEngine, TaskBudgetController, Ledger, loadRunArtifacts, RunRecorder, SessionSnapshotStoreV2, evaluateHandoffSourceEvidence,
  getCardEligibilityDecision, filterHumanMessage, estimateCacheRemainingMs, formatCacheRemaining,
  parseTestRegistry, runHarnessCli, readNativeSession, SessionSnapshotStore, readNativeSessionCard, readNativeSessionCardWithCache, extractSessionCues, extractSessionClues, matchesTestRoot,
  type SessionRef, type TrustedSnapshotAuthScope, type HandoffSourceEvidenceBundle, type SessionCard,
} from "../src/index.js";

const ref: SessionRef = { accountScope: "a", computerId: "mac", engine: "cc", sessionId: "native" };
const auth: TrustedSnapshotAuthScope = { accountScope: "a", authorizedComputerIds: ["mac"], authorizedEngines: ["cc", "codex", "pi"],
  userId: "user", currentAuthorizationRevision: 3 };
let now: number, dir: string, file: string, dbPath: string, store: SessionSnapshotStoreV2;
const live = (r = ref) => ({ ref: r, pidAlive: true, state: "idle" as const, observedAt: now });
const line = (r: object) => JSON.stringify(r) + "\n";
const turn = (content: string, timestamp = now, ttl = "5m", cwd = "/work") =>
  line({ type: "user", timestamp, cwd, message: { content } }) +
  line({ type: "assistant", timestamp, cwd, message: { stop_reason: "end_turn",
    usage: { input_tokens: 160001, cache_creation: { ["ephemeral_" + ttl + "_input_tokens"]: 1 } } } });
const open = () => new SessionSnapshotStoreV2({ dbPath, now: () => now });
const ingest = (r = ref) => store.ingest(r, { recordPath: file, live: live(r) });
const snapshot = () => store.enumerateAuthorizedSnapshots(auth);
const evidence = (maxEvidenceTokens = 2048) => store.getEvidenceSlice(auth, ref, { accountScope: "a", maxEvidenceTokens }, snapshot().snapshotDigest, 3);
beforeEach(() => {
  now = Date.now();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-v2-"));
  dbPath = path.join(dir, "snapshots.sqlite");
  file = path.join(dir, "native.jsonl");
  store = open();
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  fs.rmSync(dir, { recursive: true });
});

test("A02 A03 A07 A08 provenance, registry, cache and CLI", async () => {
  for (const header of ["[Dispatched by Next | id=d]", "[Next 派来｜id=d]", "[Next 派来的任务 | id=d]"]) {
    expect(filterHumanMessage(header)).toBeNull();
    expect(filterHumanMessage(header + "\r\n\n" + header + "\n hello  world")).toBe("hello world");
  }
  for (const tag of ["dispatch-meta", "tool-output"]) expect(filterHumanMessage("<" + tag + " id='x'>")).toBeNull();
  expect(parseTestRegistry('{"roots":["/a///","/","/a"],"sessionIds":["b","a","b"]}')).toEqual({ roots: ["/a", "/"], sessionIds: ["b","a"] });
  for (const value of ['["b","a","b"]', "b\na\nb"]) expect(parseTestRegistry(value).sessionIds).toEqual(["b","a"]);
  expect(estimateCacheRemainingMs({ engine: "pi", lastActivityAt: now }, now - 50, 99)).toBe(99);
  expect([0, 1, 60000, 60001].map(formatCacheRemaining)).toEqual(["cold", "<1m", "1m", "2m"]);
  fs.writeFileSync(file, turn("hello"));
  for (const json of [false, true]) {
    const out: string[] = [];
    expect(await runHarnessCli(["snapshot", "--claude-root", dir, "--codex-root", dir, "--no-test-registry", ...(json ? ["--json"] : [])],
      {}, s => out.push(s), () => {})).toBe(0);
    if (json) expect(JSON.parse(out[0])[0]).not.toHaveProperty("cacheRemaining");
    else expect(out[0].split("\n")[0]).toMatch(/  cacheRemaining=5m$/);
  }
});

test("S01 edits require success, text and error mentions never become touches", async () => {
  fs.writeFileSync(file, turn("Check src/a.ts") +
    line({ type: "assistant", timestamp: now, message: { content: ["b","c"].map(id => ({
      type: "tool_use", name: "Edit", id, input: { file_path: "src/" + id + ".ts" },
    })) } }));
  expect(await ingest()).toMatchObject({ touchedFiles: [] });
  store.close();
  store = open();
  fs.appendFileSync(file, line({ type: "user", timestamp: now, message: { content: [
    { type: "tool_result", tool_use_id: "b" }, { type: "tool_result", tool_use_id: "c", is_error: true, content: "Error at src/c.ts" },
  ] } }));
  expect(await ingest()).toMatchObject({ touchedFiles: ["/work/src/b.ts"], mentionedFiles: ["src/a.ts","src/c.ts"], turnCount: 1 });
  const reader = authorizedDispatchReader(store, () => auth);
  const ranked = new DispatchDecisionEngine({ snapshots: reader }).selectCandidates({ prompt: "fix", taskId: "w", workspaceDir: "/work", targetFiles: ["src/a.ts"] });
  expect(ranked[0].matchedFiles).toEqual([]);
});

test("S02 overlapping shell windows keep compound candidate refs", async () => {
  fs.writeFileSync(file, turn("build"));
  const peer = { ...ref, engine: "codex" as const };
  const concurrentSessions = [peer, { ...ref, sessionId: "third" }].map((r, i) => ({
    ref: r, workspaceDir: "/work", activeFrom: 1 + i * 10, activeTo: 20,
  }));
  expect(await store.ingest(ref, { recordPath: file, live: live(), shellObservation: {
    turnStart: 0, turnEnd: 5, changedFiles: ["build/out.js"], concurrentSessions,
  } })).toMatchObject({ touchedFiles: [], ambiguousFiles: [{ path: "/work/build/out.js", candidateRefs: [ref, peer] }] });
});

test("S03 UTF-8 checkpoint resumes after split byte and handles rotation, EACCES and recovery", async () => {
  const good = turn("第一轮");
  const next = Buffer.from(turn("第二轮"));
  const split = next.indexOf("二") + 1;
  fs.writeFileSync(file, Buffer.concat([Buffer.from(good), next.subarray(0, split)]));
  expect(await ingest()).toMatchObject({ readStatus: "partial", degradedReason: "truncated_trailing_line",
    provenance: { cursorOffsetBytes: Buffer.byteLength(good) }, turnCount: 1 });
  fs.appendFileSync(file, next.subarray(split));
  expect(await ingest()).toMatchObject({ readStatus: "fresh", turnCount: 2, lastHumanMessage: "第二轮" });
  fs.renameSync(file, file + ".old");
  fs.writeFileSync(file, turn("replacement"));
  expect(await ingest()).toMatchObject({ turnCount: 1, lastHumanMessage: "replacement" });
  vi.spyOn(fs, "accessSync").mockImplementationOnce(() => { throw Object.assign(new Error(), { code: "EACCES" }); });
  expect(await ingest()).toMatchObject({ readStatus: "unreadable", readError: "EACCES", lifecycle: "unknown",
    turnCount: null, contextTokens: null, cacheState: "unknown", hasReliableRuntimeLifecycle: false, lastKnown: { contextTokens: 160001 } });
  expect(evidence()).toMatchObject({ slice: { protectedItemsOmitted: true, items: [] } });
  expect(await ingest()).toMatchObject({ readStatus: "fresh", turnCount: 1 });
  fs.appendFileSync(file, "malformed\n");
  expect(await ingest()).toMatchObject({ readStatus: "partial", degradedReason: "truncated_trailing_line" });
});

test("S04 S10 tail negations survive compression and protected overflow blocks delivery", async () => {
  const body = Array.from({ length: 9 }, (_, i) => "必须保留模块 " + i).join("\n") + "\n禁止删除配置\nnever delete records";
  fs.writeFileSync(file, turn("[Dispatched by Next | id=d]\n\n[Next 派来｜id=d]\n" + "x".repeat(2200) + "\n" + body));
  await ingest();
  const c = store.get(ref)!;
  if (c.readStatus !== "fresh") throw Error(c.readStatus);
  expect(c.totalConstraintsCount).toBe(11);
  expect(c.lastHumanMessage).not.toContain("Next");
  const bundle = (limit: number): HandoffSourceEvidenceBundle => ({ evidenceStatus: "from_source_snapshot", sourceRef: ref,
    sourceConstraintsHeadCount: c.constraintsHead.length, sourceTotalConstraintsCount: c.totalConstraintsCount, evidenceResult: evidence(limit) });
  const result = evidence();
  if (result.status !== "ok") throw Error(result.status);
  expect(result.slice.items.map(i => i.text)).toEqual(expect.arrayContaining(body.split("\n")));
  expect(evaluateHandoffSourceEvidence(bundle(2048), { auth }).allowed).toBe(true);
  expect(evaluateHandoffSourceEvidence(bundle(2048))).toEqual({ allowed: false, reason: "missing_auth" });
  expect(evidence(1)).toMatchObject({ slice: { protectedItemsOmitted: true, truncated: true } });
  const deliver = vi.fn();
  const engine = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(store, () => auth) });
  expect(engine.decide({ taskId: "w", workspaceDir: "/work", prompt: "go", handoffEvidence: bundle(1), deliver }).status).toBe("target_unavailable");
  expect(deliver).not.toHaveBeenCalled();

  const initialRecoverable = bundle(1);
  const currentDigest = snapshot().snapshotDigest;
  const backfillSpy = vi.spyOn(store, "getEvidenceSlice");
  const recoverableBundle: HandoffSourceEvidenceBundle = {
    ...initialRecoverable,
    snapshotPort: store,
    retrievalHint: { accountScope: "a", maxEvidenceTokens: 1500 },
  };
  expect(engine.decide({
    taskId: "w-backfill", deliver: deliver.mockReturnValue({ status: "delivered" }),
    workspaceDir: "/work",
    prompt: "继续配置\n禁止删除配置",
    handoffEvidence: recoverableBundle,
    handoffAuth: auth,
    expectedSnapshotDigest: currentDigest,
  }).status).toBe("dispatched");
  expect(backfillSpy).toHaveBeenCalledTimes(1);
  expect(deliver).toHaveBeenCalledTimes(1);
  const payload = deliver.mock.calls[0][0].decoratedPrompt;
  for (const constraint of body.split("\n")) expect(payload.split(constraint)).toHaveLength(2);
});

test("S05 Claude native TTL and stale eligibility", async () => {
  fs.writeFileSync(file, turn("first", now - 420000));
  expect(await ingest()).toMatchObject({ cacheState: "cold", cacheRemainingMs: 0 });
  fs.appendFileSync(file, turn("next", now - 420000, "1h"));
  expect(await ingest()).toMatchObject({ cacheState: "hot", cacheRemainingMs: 3180000 });
  now += 61000;
  expect(store.get(ref)?.readStatus).toBe("stale");
  expect(getCardEligibilityDecision(store.get(ref)!, "auto_select")).toBe("refresh_first");
  expect(getCardEligibilityDecision(store.get(ref)!, "cost_switch")).toBe("deny");
});

test("S06 S09 authorization precedes digest, all four key parts isolate and test roots stay excluded", async () => {
  fs.writeFileSync(file, turn("local"));
  await ingest();
  const others = [{ ...ref, accountScope: "b" }, { ...ref, computerId: "other" }, { ...ref, engine: "cursor" as const }];
  for (const other of others) await store.ingest(other, { live: live(other), title: "foreign" });
  expect(snapshot().cards).toHaveLength(1);
  expect(JSON.stringify(snapshot())).not.toContain("foreign");
  for (const [i, r] of [...others, ref].entries()) {
    const rev = i === 3 ? 2 : 3;
    const reason = ["account_scope_mismatch","computer_unauthorized","engine_unauthorized","authorization_revision_stale"][i];
    expect(await store.refreshForDispatch(auth, [r], "invalid", rev)).toEqual({ status: "rejected_scope_mismatch", reason });
    expect(store.getEvidenceSlice(auth, r, { accountScope: "a" }, "invalid", rev)).toEqual({ status: "rejected_unauthorized", reason });
  }
  const old = snapshot().snapshotDigest;
  fs.appendFileSync(file, turn("new facts"));
  expect(await store.refreshForDispatch(auth, [ref], old, 3)).toMatchObject({ status: "ok", changed: true });
  expect(await store.refreshForDispatch(auth, [ref], old, 3)).toMatchObject({ status: "digest_conflict" });
  expect(store.getEvidenceSlice(auth, ref, { accountScope: "a" }, old, 3).status).toBe("digest_conflict");
  await store.reconcile({ ...ref, liveSessions: [live()], testRegistry: { roots: ["/work/"], sessionIds: [] } });
  expect(snapshot()).toMatchObject({ cards: [], excludedTestCount: 1 });
  expect(store.getEvidenceSlice(auth, ref, { accountScope: "a" }, old, 3).status).toBe("rejected_unauthorized");
});

test("S07 query ranking uses bilingual cues ahead of recency", async () => {
  fs.writeFileSync(file, turn("密码重置") + turn("invoice delivery"));
  await ingest();
  const result = store.getEvidenceSlice(auth, ref, { accountScope: "a", queryText: "password reset" }, snapshot().snapshotDigest, 3);
  if (result.status !== "ok") throw Error(result.status);
  expect(result.slice.items[0].text).toBe("密码重置");
  expect(extractSessionCues("数据库慢查询需要索引")).toEqual(extractSessionCues("slow query index"));
});

test("S08 runtime-only pin eligibility requires reliable state", async () => {
  const r = { ...ref, engine: "pi" as const };
  await store.ingest(r, { live: live(r) });
  expect(store.get(r)).toMatchObject({ readStatus: "partial", contextTokens: null, turnCount: null, cacheState: "unknown" });
  expect(getCardEligibilityDecision(store.get(r)!, "explicit_pin")).toBe("allow");
  expect(getCardEligibilityDecision(store.get(r)!, "auto_select")).toBe("deny");
  now += 61000;
  expect(getCardEligibilityDecision(store.get(r)!, "explicit_pin")).toBe("deny");
});

const fixtureDir = path.join(import.meta.dirname, "fixtures/native");
for (const engine of ["cc","codex"] as const) {
  const root = path.join(fixtureDir, engine === "cc" ? "claude-code" : "codex");
  for (const name of fs.readdirSync(root).filter(n => n.endsWith(".jsonl"))) {
    test("Golden native checkpoint " + name, async () => {
      const expected = JSON.parse(fs.readFileSync(path.join(root, name.replace(".jsonl", ".card.json")), "utf8"));
      const { sessionId, touchedFiles, turnCount, contextTokens, linkedPullRequests, lastHumanMessage } = expected;
      const r = { ...ref, engine, sessionId };
      const lines = fs.readFileSync(path.join(root, name), "utf8").trimEnd().split("\n");
      for (const record of lines) {
        fs.appendFileSync(file, record + "\n");
        await ingest(r);
      }
      expect(store.get(r)).toMatchObject({ readStatus: "fresh", touchedFiles, turnCount, contextTokens, linkedPullRequests,
        lastHumanMessage, lastActivityAt: Date.parse(expected.lastActivityAt) });
    });
  }
}

const cases = [
  ["R08", "继续改当前仓库的 src/refunds.ts", "refunds", "退款", null],
  ["R09", "继续把退款那里弄完", "refunds", "退款", "refunds"],
  ["R24", "继续把退款那里弄完", "refunds", "退款", "refunds"],
  ["R10", "继续昨天那个北区灰度任务", "release", "约定只灰度北区", "release"],
  ["R11", "继续处理退款工单", "refunds", "工单 RF77", "refunds"],
  ["R22", "继续工单 RF77", "refunds", "继续工单", "refunds"],
  ["R25", "继续处理头像的事", "avatar", "修复头像校验", "avatar"],
  ["R29", "之前那笔钱要原路退回，进展如何", "refunds", "退款申请的处理状态", "refunds"],
  ["R30", "继续上次那个密码重置", "password", "password reset", "password"],
  ["R30-reverse", "slow query index", "db", "数据库慢查询索引", "db"],
] as const;

test.each(cases)("DecisionParity %s with reversed order, misleading titles and inverted cache", async (id, prompt, name, text, expected) => {
  const workspaceDir = "/sample/current";
  const workItemId = id === "R11" || id === "R22" ? "RF77" : undefined;
  const distractor = id === "R25" ? "检查昵称模块" : id === "R29" ? "跟踪包裹配送时效" : id === "R30" ? "invoice delivery" : "login";
  const entries = id === "R08" ? [name] : ["login", ...(["R09", "R24"].includes(id) ?
    Array.from({ length: 8 }, (_, i) => "module" + i) : []), name];
  if (id === "R24") entries.reverse();
  for (const invert of [false, true]) {
    const lossless: SessionCard[] = [];
    for (const sessionId of invert ? [...entries].reverse() : entries) {
      const target = sessionId === name;
      const engine = id === "R11" && !target ? "codex" : "cc";
      const r = { ...ref, sessionId, engine } as const;
      const recordPath = path.join(dir, sessionId + ".jsonl");
      const cwd = id === "R08" ? "/sample/other" : workspaceDir;
      const timestamp = now - ((target !== invert) ? 86400000 : 0);
      const message = target ? text : sessionId === "login" ? distractor : sessionId;
      const records = engine === "codex" ?
        [ { type: "session_meta", payload: { id: sessionId, cwd } },
          { type: "event_msg", payload: { type: "user_message", message } },
          { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 5000 } } } },
          { type: "event_msg", payload: { type: "task_complete" } } ].map(v => line({ ...v, timestamp })).join("") :
        turn(message, timestamp, "5m", cwd) + (target ? line({ type: "assistant", timestamp, message: {
          stop_reason: "end_turn", content: "context ".repeat(80000), usage: { input_tokens: 160001 },
        } }) : "") + (id === "R08" ? line({ type: "assistant", timestamp, message: { content: [
          { type: "tool_use", id: "edit", name: "Write", input: { file_path: "src/refunds.ts" } },
        ] } }) + line({ type: "user", timestamp, message: { content: [{ type: "tool_result", tool_use_id: "edit" }] } }) : "");
      fs.writeFileSync(recordPath, records);
      const closed = id === "R22" && target;
      const original = await readNativeSessionCard(recordPath, { engine, computerId: "mac", now: () => now, testRegistryPath: null });
      if (!original) throw Error("missing original");
      lossless.push({ ...original, workItemId: target ? workItemId : undefined, lifecycle: closed ? "closed_recoverable" : "idle_open" });
      await store.ingest(r, { recordPath, live: { ...live(r), pidAlive: !closed }, title: target ? distractor : text,
        workItemId: target ? workItemId : undefined });
    }
    const full = { list: () => lossless, get: (s: string) => lossless.find(c => c.sessionId === s) };
    const compact = authorizedDispatchReader(store, () => auth);
    const decisions = [full, compact].map(snapshots => {
      const d = new DispatchDecisionEngine({ snapshots }).decide({ taskId: id, prompt, workspaceDir, workItemId,
        targetFiles: id === "R08" ? ["src/refunds.ts"] : [] });
      expect(d.candidates.length).toBeLessThanOrEqual(5);
      expect(d.candidates[0]?.session.sessionId ?? null).toBe(expected);
      expect(d.record.selectedSessionId).toBe(expected);
      if (!expected) expect(d.action).toBe("open_new");
      return [d.action, d.engine, d.record.selectedSessionId, d.status];
    });
    expect(decisions[1]).toEqual(decisions[0]);
  }
});

test("WAL disk compression, bounded retrieval and incremental refresh benchmark", async () => {
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
  for (let i = 0; i < 100; i++) {
    fs.appendFileSync(file, turn("must retain rule " + i) + line({ type: "assistant", timestamp: now,
      message: { content: [{ type: "text", text: "analysis of test results ".repeat(6000) }], stop_reason: "end_turn" } }));
  }
  await ingest();
  expect(fs.existsSync(dbPath + "-wal")).toBe(true);
  const timings: number[] = [];
  let digest = snapshot().snapshotDigest;
  for (let i = 0; i < 60; i++) {
    fs.appendFileSync(file, turn("check change " + i));
    const start = performance.now();
    const result = await store.refreshForDispatch(auth, [ref], digest, 3);
    timings.push(performance.now() - start);
    if (result.status !== "ok") throw Error(result.status);
    expect(result.snapshot.modelCallsUsed).toBe(0);
    digest = result.snapshot.snapshotDigest;
  }
  const start = performance.now();
  for (let i = 0; i < 1000; i++) store.get(ref);
  const readMs = (performance.now() - start) / 1000;
  const slice = evidence(700);
  if (slice.status !== "ok") throw Error(slice.status);
  expect(store.get(ref)).toMatchObject({ turnCount: 160, totalConstraintsCount: 100 });
  store.close();
  const raw = fs.statSync(file).size;
  const disk = fs.statSync(dbPath).size;
  store = open();
  const reduction = 1 - Buffer.byteLength(JSON.stringify(slice.slice)) / raw;
  const ratio = raw / disk;
  const p95 = timings.sort((a,b) => a - b)[Math.ceil(timings.length * 0.95) - 1];
  console.log({ raw, disk, ratio, reduction, readMs, p95, modelCallsUsed: snapshot().modelCallsUsed });
  expect(network).not.toHaveBeenCalled();
  expect(snapshot().modelCallsUsed).toBe(0);
  expect(ratio).toBeGreaterThanOrEqual(500);
  expect(reduction).toBeGreaterThanOrEqual(0.90);
  expect(readMs).toBeLessThanOrEqual(1);
  expect(p95).toBeLessThanOrEqual(10);
}, 45000);

test("unconfirmed user limits survive restart without adding a second turn", async () => {
  fs.writeFileSync(file, turn("initial") + line({ type: "user", timestamp: now, message: { content: "never push" } }));
  expect(await ingest()).toMatchObject({ totalConstraintsCount: 1, turnCount: 1 });
  expect(evidence(0)).toMatchObject({ slice: { protectedItemsOmitted: true } });
  store.close();
  store = open();
  fs.appendFileSync(file, line({ type: "api-request", timestamp: now }));
  expect(await ingest()).toMatchObject({ totalConstraintsCount: 1, turnCount: 2 });
});

test("Codex failed commands and patches cannot claim files", async () => {
  const r = { ...ref, engine: "codex" as const };
  const event = (payload: object) => line({ timestamp: now, type: "event_msg", payload });
  fs.writeFileSync(file, line({ type: "session_meta", timestamp: now, payload: { id: r.sessionId, cwd: "/work" } }) +
    event({ type: "exec_command_begin", call_id: "a", command: "echo nope > nope.txt" }) +
    event({ type: "patch_apply_begin", call_id: "b", changes: { "wrong.ts": {} } }));
  await ingest(r);
  fs.appendFileSync(file, event({ type: "exec_command_end", call_id: "a", exit_code: 1, stderr: "nope.txt" }) +
    event({ type: "patch_apply_end", call_id: "b", success: false }));
  expect(await ingest(r)).toMatchObject({ mentionedFiles: ["nope.txt"], touchedFiles: [] });
});

const request = { taskId: "queued", targetSessionId: ref.sessionId, workspaceDir: "/work", prompt: "continue" };
const dispatcher = (scope: () => TrustedSnapshotAuthScope) => new DispatchDecisionEngine({
  snapshots: authorizedDispatchReader(store, scope), ledger: new Ledger(path.join(dir, "queue.log")),
});

test.each(["account", "computer", "revision", "engine", "missing"])("queued binding survives replay and rejects changed %s", async change => {
  fs.writeFileSync(file, turn("limits"));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const engine = dispatcher(() => auth);
  const queued = engine.decide(request);
  expect(queued.status).toBe("queued");
  expect(queued.record).toMatchObject({ targetRef: ref, authorizationRevision: 3 });
  const next = { ...auth };
  if (change === "account") next.accountScope = "b";
  if (change === "revision") next.currentAuthorizationRevision++;
  if (change === "computer") next.authorizedComputerIds = ["other"];
  if (change === "engine") next.authorizedEngines = ["pi"];
  const alternate = { ...ref, accountScope: next.accountScope, computerId: next.authorizedComputerIds[0] };
  if (change === "missing") await store.ingest(ref, {}, { sessionIds: [ref.sessionId], roots: [] });
  else await ingest(alternate);
  const restored = dispatcher(() => next);
  expect(dispatcher(() => auth).queuedForSession(ref.sessionId)[0]).toMatchObject({ targetRef: ref, authorizationRevision: 3 });
  expect(restored.queuedForSession(ref.sessionId)).toHaveLength(change === "missing" ? 1 : 0);
  const send = vi.fn();
  const rejected = restored.drainNextIfIdle(ref.sessionId, send);
  expect(rejected).toMatchObject({ status: "target_unavailable", record: { taskId: "", candidates: [], selectedSessionId: null } });
  expect(rejected?.record).not.toHaveProperty("targetRef");
  expect(send).not.toHaveBeenCalled();
  expect(dispatcher(() => next).queuedForSession(ref.sessionId)).toHaveLength(0);
});

test("a coordinator cannot relabel a different reader account during replay", async () => {
  fs.writeFileSync(file, turn("limits"));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  expect(dispatcher(() => auth).decide(request).status).toBe("queued");
  await ingest({ ...ref, accountScope: "b" });
  const restored = new DispatchDecisionEngine({
    authScope: () => auth, snapshots: authorizedDispatchReader(store, () => ({ ...auth, accountScope: "b" })),
    ledger: new Ledger(path.join(dir, "queue.log")),
  });
  const send = vi.fn();
  expect(restored.drainNextIfIdle(ref.sessionId, send)?.status).toBe("target_unavailable");
  expect(send).not.toHaveBeenCalled();
});

test("precomputed evidence cannot cross accounts, devices, engines or revisions", async () => {
  fs.writeFileSync(file, turn("never publish"));
  await ingest();
  const bundle: HandoffSourceEvidenceBundle = { evidenceStatus: "from_source_snapshot", sourceRef: ref,
    evidenceResult: evidence(), sourceConstraintsHeadCount: 1, sourceTotalConstraintsCount: 1, snapshotPort: store };
  const backfill = vi.spyOn(store, "getEvidenceSlice");
  for (const changed of [{ accountScope: "b" }, { authorizedComputerIds: [] }, { authorizedEngines: [] }, { currentAuthorizationRevision: 4 }]) {
    const current = { ...auth, ...changed };
    expect(evaluateHandoffSourceEvidence(bundle, { auth: current, expectedSnapshotDigest: snapshot().snapshotDigest }).allowed).toBe(false);
    const send = vi.fn();
    expect(dispatcher(() => current).decide({ ...request, handoffEvidence: bundle, handoffAuth: auth, deliver: send }).status).toBe("target_unavailable");
    expect(send).not.toHaveBeenCalled();
  }
  expect(backfill).not.toHaveBeenCalled();
});

test("backfilled multiline limits travel intact through queue, ledger and delivery", async () => {
  const limit = "Never edit these files:\n- config.json\n- secrets.env";
  const second = "禁止删除：\n  1. settings.ts\n  2. example.env";
  fs.writeFileSync(file, turn(limit + "\n\n" + second));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const result = evidence();
  if (result.status !== "ok") throw Error(result.status);
  expect(result.slice.items.filter(i => i.protected).map(i => i.text)).toEqual([limit, second]);
  const engine = dispatcher(() => auth);
  const bundle: HandoffSourceEvidenceBundle = { evidenceStatus: "from_source_snapshot", sourceRef: ref,
    evidenceResult: evidence(2), sourceConstraintsHeadCount: 2, sourceTotalConstraintsCount: 2, snapshotPort: store };
  const backfill = vi.spyOn(store, "getEvidenceSlice");
  expect(engine.decide({ ...request, expectedSnapshotDigest: snapshot().snapshotDigest, handoffEvidence: bundle }).status).toBe("queued");
  expect(backfill).toHaveBeenCalledTimes(1);
  expect(engine.queuedForSession(ref.sessionId)[0].prompt).toContain(limit);
  await ingest();
  const send = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, send)?.status).toBe("dispatched");
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: expect.stringContaining(limit + "\n" + second) }));
});

test("reliable partial runtime permits explicit pins without a cost or automatic selection", async () => {
  const r = { ...ref, engine: "pi" as const };
  await store.ingest(r, { live: live(r), workspaceDir: "/work" });
  const reader = authorizedDispatchReader(store, () => auth);
  expect(reader.get(r.sessionId)).toMatchObject({ readStatus: "partial", hasReliableRuntimeLifecycle: true, cacheState: "unknown", contextTokens: null });
  expect(reader.list()).toEqual([]);
  const engine = new DispatchDecisionEngine({ snapshots: reader });
  expect(engine.selectCandidates(request)).toHaveLength(0);
  const send = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver: send })).toMatchObject({ status: "dispatched", selectedSession: { contextTokens: null },
    record: { estimatedTokens: null, estimate: null, shadowAdvice: null } });
  now += 61000;
  expect(engine.decide({ ...request, deliver: send }).status).toBe("target_unavailable");
  expect(send).toHaveBeenCalledTimes(1);
});

test("in-flight rebuild exposes only the committed checkpoint for a digest", async () => {
  fs.writeFileSync(file, Array.from({ length: 7 }, (_, i) => turn("must preserve " + i)).join(""));
  await ingest();
  const digest = snapshot().snapshotDigest;
  const oldEvidence = () => store.getEvidenceSlice(auth, ref, { accountScope: "a" }, digest, 3);
  const before = oldEvidence();
  expect(before).toMatchObject({ slice: { items: expect.any(Array) } });
  if (before.status !== "ok") throw Error(before.status);
  expect(before.slice.items).toHaveLength(7);
  const writing = store.ingest(ref, { recordPath: dir + "/./native.jsonl" });
  await Promise.resolve();
  expect(oldEvidence()).toEqual(before);
  await writing;
  expect(oldEvidence()).toEqual(before);
});

test("unchanged file refresh skips checkpoint writes but updates observed runtime", async () => {
  fs.writeFileSync(file, turn("initial"));
  const first = await ingest();
  if (first?.readStatus !== "fresh") throw Error("expected a fresh snapshot");
  now += 70000;
  expect(store.get(ref)?.readStatus).toBe("stale");
  const updated = await ingest();
  expect(updated).toEqual(expect.objectContaining({ readStatus: "fresh", provenance: first.provenance }));
  store.close();
  store = open();
  expect(store.get(ref)?.readStatus).toBe("fresh");
});

test.each(["5m", "1h"])("pending prompts preserve model time and CLI uses native %s cache consistently", async ttl => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  fs.writeFileSync(file, turn("old", now - 420000, ttl) + line({ type: "user", timestamp: now, message: { content: "never touch a.ts" } }));
  const hot = ttl === "1h";
  expect(await readNativeSessionCardWithCache(file, { computerId: ref.computerId, testRegistryPath: null, now: () => now }))
    .toMatchObject({ cacheTtlMs: hot ? 3600000 : 300000, card: { cacheState: hot ? "hot" : "cold", cacheRemainingMs: hot ? 3180000 : 0 } });
  expect(await ingest()).toMatchObject({ turnCount: 1, lastActivityAt: now - 420000, cacheState: hot ? "hot" : "cold",
    constraintsHead: ["never touch a.ts"], mentionedFiles: ["a.ts"] });
  const out: string[] = [];
  await runHarnessCli(["snapshot", "--claude-root", dir, "--codex-root", dir, "--no-test-registry"], {}, s => out.push(s), () => {});
  expect(out[0].split("\n")[0]).toMatch(hot ? /cache=hot .*cacheRemaining=53m$/ : /cache=cold .*cacheRemaining=cold$/);
  await runHarnessCli(["snapshot", "--claude-root", dir, "--codex-root", dir, "--no-test-registry", "--json"], {}, s => out.push(s), () => {});
  const card = JSON.parse(out[1])[0];
  expect(card.cacheState).toBe(hot ? "hot" : "cold");
  expect(card).not.toHaveProperty("cacheRemaining");
  expect(card).not.toHaveProperty("cacheTtlMs");
  expect(card).not.toHaveProperty("cacheRemainingMs");
});

test("test roots follow the first native workspace across cwd changes and restart", async () => {
  const launch = path.join(dir, "launch"), alias = path.join(dir, "alias");
  fs.mkdirSync(launch);
  fs.symlinkSync(launch, alias);
  const registry = { roots: [alias], sessionIds: [] };
  fs.writeFileSync(file, turn("first", now, "5m", launch) + turn("second", now, "5m", "/elsewhere"));
  expect(await store.ingest(ref, { recordPath: file, live: live() }, registry)).toBeUndefined();
  store.close();
  store = open();
  fs.appendFileSync(file, turn("third"));
  await store.ingest(ref, { live: live() }, registry);
  expect(snapshot()).toMatchObject({ cards: [], excludedTestCount: 1 });
});

test("filtered digest survives restart and advanced native data blocks stale evidence", async () => {
  fs.writeFileSync(file, turn("must keep old"));
  await ingest();
  await store.ingest({ ...ref, sessionId: "other" }, { workspaceDir: "/other" });
  const { snapshotDigest } = store.enumerateAuthorizedSnapshots(auth, { workspaceDir: "/work", engines: ["cc"] });
  store.close();
  store = open();
  const read = () => store.getEvidenceSlice(auth, ref, { accountScope: "a" }, snapshotDigest, 3);
  expect(read()).toMatchObject({ status: "ok", slice: { protectedItemsOmitted: false } });
  expect(await store.refreshForDispatch(auth, [ref], snapshotDigest, 3)).toMatchObject({ status: "ok", changed: false });
  fs.appendFileSync(file, turn("never delete"));
  expect(read()).toMatchObject({ status: "ok", slice: { unreadableNotice: "stale_snapshot", protectedItemsOmitted: true } });
  expect(await store.refreshForDispatch(auth, [ref], snapshotDigest, 3)).toMatchObject({ status: "ok", changed: true });
});

function handoff(count = 1): HandoffSourceEvidenceBundle {
  return { evidenceStatus: "from_source_snapshot", sourceRef: ref, evidenceResult: evidence(),
    sourceConstraintsHeadCount: count, sourceTotalConstraintsCount: count };
}

test("open_new authorizes the actual device and engine including fallback before sending history", async () => {
  const source = { ...ref, engine: "codex" as const };
  const scope = { ...auth, authorizedEngines: ["codex"] as const };
  fs.writeFileSync(file, line({ type: "session_meta", timestamp: now, payload: { id: source.sessionId, cwd: "/work" } }) +
    line({ type: "event_msg", timestamp: now, payload: { type: "user_message", message: "Never edit a.ts" } }));
  await ingest(source);
  const digest = store.enumerateAuthorizedSnapshots(scope).snapshotDigest;
  const bundle: HandoffSourceEvidenceBundle = { evidenceStatus: "from_source_snapshot", sourceRef: source,
    evidenceResult: store.getEvidenceSlice(scope, source, { accountScope: "a" }, digest, 3),
    sourceConstraintsHeadCount: 1, sourceTotalConstraintsCount: 1 };
  const deliver = vi.fn((_payload: unknown) => ({ status: "delivered" as const }));
  const engine = new DispatchDecisionEngine({ snapshots: { list: () => [], get: () => undefined } });
  const req = { taskId: "new", workspaceDir: "/other", prompt: "Continue", handoffAuth: scope, handoffEvidence: bundle, deliver };
  for (const override of [{ computerId: "other" }, { engine: "cc" as const, allowEngineFallback: true },
    { availableEngines: ["cc"] as const }]) {
    expect(engine.decide({ ...req, ...override }).status).toBe("target_unavailable");
  }
  for (const override of [{ authorizedComputerIds: [] }, { authorizedEngines: [] }]) {
    expect(engine.decide({ ...req, handoffEvidence: undefined, handoffAuth: { ...scope, ...override } }).status).toBe("target_unavailable");
  }
  expect(deliver).not.toHaveBeenCalled();
  expect((await engine.decideAsync({ ...req, deliver: async payload => deliver(payload) })).status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ action: "open_new", engine: "codex", computerId: "mac",
    decoratedPrompt: expect.stringContaining("Never edit a.ts") }));
});

test("one-time handoff authorization cannot enqueue a task without a renewable scope", async () => {
  fs.writeFileSync(file, turn("keep settings"));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const { get, list } = authorizedDispatchReader(store, () => auth);
  const engine = new DispatchDecisionEngine({ snapshots: { get, list } });
  expect(engine.decide({ ...request, handoffAuth: auth, handoffEvidence: handoff() }).status).toBe("target_unavailable");
  expect(engine.queuedForSession(ref.sessionId)).toHaveLength(0);
});

test("protected units survive Markdown blank lines and similar filename prefixes", async () => {
  const block = "Never edit these files:\n\n- a.ts\n- b.ts";
  const more = "禁止修改：\n\n\n+ c.ts\n+ d.ts";
  fs.writeFileSync(file, turn("Never edit a.ts\n" + block + "\n\n" + more + "\n\n必须备份"));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const decision = dispatcher(() => auth).decide({ ...request, prompt: "Never edit a.tsx\nContinue。必须备份。",
    handoffEvidence: handoff(4), deliver });
  expect(decision.status).toBe("dispatched");
  expect(decision.decoratedPrompt.split("\n")).toEqual(expect.arrayContaining(["Never edit a.tsx", "Never edit a.ts"]));
  expect(decision.decoratedPrompt.split("必须备份")).toHaveLength(2);
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: expect.stringContaining(block + "\n" + more) }));
});

test("redacted constraints retain actions and variables through ledger replay and delivery", async () => {
  const tokens = ["sk-", "ghp_", "gho_", "github_pat_", "AKIA", "AIza", "xoxb-"].map(prefix => prefix + "example".repeat(4));
  const assignments = ['API_KEY=abc123', 'password="two words"', 'token=foo456', 'secret=bar789', 'Bearer abc.def.123', 'token=Bearer secondary.value'];
  const limit = "Never publish " + [...tokens, ...assignments, "API_KEY=$ENV_NAME", "password=<PLACEHOLDER>"].join(" ");
  const marker = (side: string) => ["-----" + side, "RSA", "PRIVATE", "KEY-----"].join(" ");
  fs.writeFileSync(file, turn(limit + "\nKeep private " + marker("BEGIN") + "\nexampleBody\n" + marker("END")));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(2) });
  expect(result.status).toBe("queued");
  await ingest();
  const send = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, send)?.status).toBe("dispatched");
  for (const text of [result.decoratedPrompt, fs.readFileSync(path.join(dir, "queue.log"), "utf8"), JSON.stringify(send.mock.calls)]) {
    for (const secret of [...tokens, "abc123", "two words", "foo456", "bar789", "abc.def.123", "secondary.value", "PRIVATE KEY", "exampleBody"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain("Never publish [redacted]");
    expect(text).toContain("API_KEY=$ENV_NAME password=<PLACEHOLDER>");
    expect(text).toContain("Keep private [redacted]");
  }
});

test("a secret alone cannot stand in for an actionable protected constraint", async () => {
  fs.writeFileSync(file, turn("Never token=abc123"));
  await ingest();
  const deliver = vi.fn();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: false, reason: "protected_evidence_incomplete" });
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }).status).toBe("target_unavailable");
  expect(deliver).not.toHaveBeenCalled();
});

test.each([false, true])("legacy checkpoint rebuilds launch directory and historical constraints with append=%s", async append => {
  const launch = path.join(dir, "testing");
  fs.mkdirSync(launch);
  const limit = "Never edit these files:\n\n- a.ts\n- b.ts";
  fs.writeFileSync(file, turn(limit, now, "5m", launch) + turn("second"));
  await ingest();
  store.close();
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare("SELECT state FROM snapshots_v2").get()!;
    const old = deserialize(inflateRawSync(row.state as Uint8Array));
    old.facts.items.clear();
    if (append) {
      old.parserVersion = old.cursor.parserVersion = 1;
      old.launchWorkspaceDir = old.cursor.launchWorkspaceDir = "/work";
    } else {
      old.parserVersion = old.cursor.parserVersion = 3;
      delete old.launchWorkspaceDir;
      delete old.cursor.launchWorkspaceDir;
    }
    db.prepare("UPDATE snapshots_v2 SET state=?").run(deflateRawSync(serialize(old)));
  } finally { db.close(); }
  store = open();
  if (append) fs.appendFileSync(file, turn("third"));
  expect(await store.ingest(ref, {}, { roots: [launch], sessionIds: [] })).toBeUndefined();
  expect(snapshot().excludedTestCount).toBe(1);
  expect(await store.ingest(ref, {}, { roots: [], sessionIds: [] })).toMatchObject({
    constraintsHead: [limit], turnCount: append ? 3 : 2 });
});

test("plain readers cannot send prior history across devices without a trusted scope", async () => {
  fs.writeFileSync(file, turn("Never publish notes.md"));
  await ingest();
  const engine = new DispatchDecisionEngine({ snapshots: { get: () => undefined, list: () => [] } });
  const deliver = vi.fn();
  const result = engine.decide({ taskId: "new", prompt: "continue", computerId: "remote",
    workspaceDir: "/other", handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("target_unavailable");
  expect(result.reason).toContain("missing_auth");
  expect(result.decoratedPrompt).not.toContain("notes.md");
  expect(deliver).not.toHaveBeenCalled();
});

test("multiline credentials are removed from queued history, prompts and ledger without consuming lists", async () => {
  const list = "Never share this password:\n  - first.env\n  - second.env";
  fs.writeFileSync(file, turn("Never share this password:\n  exampleValue123\n\n" + list));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const engine = dispatcher(() => auth);
  const pem = (side: string) => ["-----" + side, "RSA", "PRIVATE", "KEY-----"].join(" ");
  const prompt = 'Continue\napi_key:\r\n  "secretValue456"\n' + pem("BEGIN") + "\nprivateBody\n" + pem("END");
  const result = engine.decide({ ...request, prompt, handoffEvidence: handoff(2) });
  expect(result.status).toBe("queued");
  expect(result.decoratedPrompt).toContain("Never share this password:\n  [redacted]");
  expect(result.decoratedPrompt).toContain(list);
  await ingest();
  const send = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, send)?.status).toBe("dispatched");
  for (const text of [result.decoratedPrompt, JSON.stringify(engine.queuedForSession(ref.sessionId)),
    fs.readFileSync(path.join(dir, "queue.log"), "utf8"), JSON.stringify(send.mock.calls)]) {
    expect(text).not.toMatch(/exampleValue123|secretValue456|privateBody|PRIVATE KEY/);
    expect(text).toContain("[redacted]");
  }
});

test("filename prefixes survive redaction but lost constraint objects block delivery", async () => {
  const limit = "Never edit sk-config.ts\nNever touch sk-configuration-production.ts";
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const send = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher(() => auth).decide({ ...request, deliver: send, handoffEvidence: handoff(2) }).decoratedPrompt).toContain(limit);
  expect(send).toHaveBeenCalledTimes(1);
  fs.appendFileSync(file, turn("Never edit sk-ant-api03-" + "1234567890abcdef"));
  await ingest();
  const blocked = dispatcher(() => auth).decide({ ...request, deliver: send, handoffEvidence: handoff(3) });
  expect(blocked.status).toBe("target_unavailable");
  expect(blocked.reason).toContain("protected_evidence_incomplete");
  expect(send).toHaveBeenCalledTimes(1);
});

test("a colon binds blank-separated list items without absorbing the next paragraph", () => {
  const block = "Never edit these files:\n\n- a.ts\n\n- b.ts";
  const next = "禁止删除：\n\nc.ts\n\nd.ts";
  expect(extractSessionClues(block + "\n\n" + next + "\n\nPublish the build").constraints).toEqual([block, next]);
});

test("a protected list item cannot absorb sibling tasks", () => {
  const one = "- Never change a.ts";
  const nested = "- Never edit:\n  - a.ts\n\n  - b.ts";
  for (const text of [one, nested]) expect(extractSessionClues(text + "\n- Publish the build").constraints).toEqual([text]);
});

test("a checkpoint without native cwd retains shell attribution on unchanged reads", async () => {
  fs.writeFileSync(file, line({ type: "assistant", timestamp: now, message: { usage: { input_tokens: 50 }, stop_reason: "end_turn" } }));
  const initial = await store.ingest(ref, { recordPath: file, live: live(), workspaceDir: "/work",
    shellObservation: { turnStart: 1, turnEnd: 5, changedFiles: ["a.ts"], concurrentSessions: [] } });
  expect(initial).toMatchObject({ touchedFiles: ["/work/a.ts"] });
  expect(await store.ingest(ref, {})).toEqual(initial);
  store.close();
  store = open();
  expect(await store.ingest(ref, {})).toEqual(initial);
});

test("idempotent retries return the original sanitized handoff after restart only to the authorized scope", async () => {
  fs.writeFileSync(file, turn("Never share this password:\n  privateExample"));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const req = { ...request, dispatchId: "retry", handoffEvidence: handoff(), deliver };
  const engine = dispatcher(() => auth);
  const first = engine.decide(req);
  expect(first.status).toBe("dispatched");
  expect(first.decoratedPrompt).toContain("Never share this password:\n  [redacted]");
  expect(first.record.decoratedPrompt).toBe(first.decoratedPrompt);
  expect(engine.decide(req).decoratedPrompt).toBe(first.decoratedPrompt);
  expect(dispatcher(() => auth).decide({ ...req, prompt: "changed" }).decoratedPrompt).toBe(first.decoratedPrompt);
  const other = dispatcher(() => ({ ...auth, accountScope: "other" })).decide(req);
  expect(other.status).toBe("target_unavailable");
  expect(JSON.stringify(other)).not.toContain("Never share");
  expect(deliver).toHaveBeenCalledTimes(1);
});

test("ordinary open_new replay is scoped across accounts, revisions and unscoped readers", () => {
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const req = { dispatchId: "ordinary", taskId: "new", workspaceDir: "/work", prompt: "account A private notes", deliver };
  const first = dispatcher(() => auth).decide(req);
  expect(first.record).toMatchObject({ accountScope: "a", authorizationRevision: 3, action: "open_new", status: "dispatched" });
  expect(dispatcher(() => auth).decide(req).decoratedPrompt).toBe(first.decoratedPrompt);
  for (const engine of [
    dispatcher(() => ({ ...auth, accountScope: "b" })),
    dispatcher(() => ({ ...auth, currentAuthorizationRevision: 4 })),
    new DispatchDecisionEngine({ snapshots: { list: () => [], get: () => undefined }, ledger: new Ledger(path.join(dir, "queue.log")) }),
  ]) {
    const retry = engine.decide({ ...req, taskId: "current", prompt: "other request" });
    expect(retry).toMatchObject({ status: "target_unavailable", admission: "none", decoratedPrompt: "",
      record: { taskId: "current", snapshotDigest: "", selectedSessionId: null, candidates: [], provenanceBanner: "", decoratedPrompt: "" } });
    expect(retry.record).not.toHaveProperty("accountScope");
    expect(JSON.stringify(retry)).not.toContain(req.prompt);
    expect(engine.getRecord(req.dispatchId)).toBeUndefined();
    expect(engine.listRecords()).toEqual([]);
  }
  expect(deliver).toHaveBeenCalledTimes(1);
});

test("revoked queue entries are hidden from queries, telemetry and drain results", async () => {
  const limit = "Never edit private-notes.md";
  fs.writeFileSync(file, turn(limit));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const req = { ...request, dispatchId: "scoped", prompt: "private work request", handoffEvidence: handoff() };
  let scope = auth;
  const engine = dispatcher(() => scope);
  expect(engine.decide(req).status).toBe("queued");
  expect(engine.queuedForSession(ref.sessionId)[0].prompt).toContain(limit);
  scope = { ...auth, accountScope: "b" };
  await ingest({ ...ref, accountScope: "b" });
  const checkHidden = () => {
    expect(engine.queuedForSession(ref.sessionId)).toEqual([]);
    expect(engine.getRecord(req.dispatchId)).toBeUndefined();
    expect(engine.listRecords()).toEqual([]);
    expect(engine.listRecordsForTask(req.taskId)).toEqual([]);
    expect(engine.reconcileTokens(req.dispatchId, 20)).toBeUndefined();
    expect(engine.recordOutcome(req.dispatchId, { accepted: true })).toBeUndefined();
  };
  checkHidden();
  const send = vi.fn();
  const result = engine.drainNextIfIdle(ref.sessionId, send);
  expect(result).toMatchObject({ status: "target_unavailable", item: { prompt: "", decoratedPrompt: "" },
    record: { taskId: "", selectedSessionId: null, candidates: [], snapshotDigest: "", computerId: null,
      decoratedPrompt: "", provenanceBanner: "", actualTokens: null, outcome: null } });
  expect(result?.item).toMatchObject({ taskId: "", sessionId: "" });
  for (const field of ["sourceRef", "targetRef", "accountScope", "authorizationRevision"]) {
    expect(result?.item).not.toHaveProperty(field);
    expect(result?.record).not.toHaveProperty(field);
  }
  expect(JSON.stringify(result)).not.toMatch(/private work request|private-notes|Dispatched by Next/);
  expect(send).not.toHaveBeenCalled();
  checkHidden();
  expect(dispatcher(() => auth).getRecord(req.dispatchId)).toBeUndefined();
});

test.each(["|", ">-", "|+2", ""])("credential block %s never reaches prompts, queue, ledger or delivery", async marker => {
  const body = "Never share these credentials:\n  password: " + marker + "\n    sampleDemo1234\n\n    anotherPrivateLine\n  Keep docs.md";
  const normalized = body.replace(/ +\n/gu, "\n");
  const expected = marker ? [normalized] : [normalized.slice(0, normalized.lastIndexOf("\n")), "Keep docs.md"];
  expect(extractSessionClues(body).constraints).toEqual(expected);
  fs.writeFileSync(file, turn(body));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const engine = dispatcher(() => auth);
  const result = engine.decide({ ...request, prompt: "Continue\napi_key: >-\n  promptDemo1234\n  secondValue", handoffEvidence: handoff() });
  expect(result.status).toBe("queued");
  const queued = engine.queuedForSession(ref.sessionId);
  expect(queued[0].prompt).toContain("Keep docs.md");
  await ingest();
  const send = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.drainNextIfIdle(ref.sessionId, send)?.status).toBe("dispatched");
  for (const text of [result.decoratedPrompt, JSON.stringify(queued), JSON.stringify(send.mock.calls),
    fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
    expect(text).not.toMatch(/sampleDemo1234|anotherPrivateLine|promptDemo1234|secondValue/);
    expect(text).toContain("[redacted]");
  }
});

test("a credential block without a bounded body blocks the handoff", async () => {
  fs.writeFileSync(file, turn("Never share these credentials:\n  password: |"));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: false, reason: "protected_evidence_incomplete" });
});

test("extensionless files and directories stay in the constraint but separate tasks do not", async () => {
  const limit = "Never change:\nREADME\nLICENSE\nMakefile\nsrc/auth/\n/work/docs";
  for (const suffix of ["\n\nPlease deploy now", "\n\nDeploy", "\nPublish", "\n\nNEXT"]) {
    expect(extractSessionClues(limit + suffix).constraints).toEqual([limit]);
  }
  fs.writeFileSync(file, turn(limit + "\n\nPlease deploy now"));
  await ingest();
  const send = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, deliver: send, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: expect.stringContaining(limit) }));
  expect(result.decoratedPrompt).not.toContain("deploy");
});

test("a registry batch resolves each missing root once while session paths remain live", async () => {
  const roots = Array.from({ length: 200 }, (_, i) => path.join(dir, "missing-" + i));
  const start = performance.now();
  let hits = 0;
  for (let i = 0; i < 300; i++) if (matchesTestRoot(dir, roots)) hits++;
  const elapsed = performance.now() - start;
  console.log("Registry root benchmark", { elapsed });
  expect(hits).toBe(0);
  expect(elapsed).toBeLessThan(500);
  const resolve = vi.spyOn(fs.realpathSync, "native");
  const batch = [...roots];
  for (let i = 0; i < 300; i++) matchesTestRoot(dir, batch);
  expect(resolve.mock.calls.filter(([value]) => roots.includes(String(value)))).toHaveLength(200);
  expect(resolve.mock.calls.length).toBeLessThanOrEqual(501);
  const alias = path.join(dir, "alias");
  expect(matchesTestRoot(alias, roots)).toBe(false);
  fs.mkdirSync(roots[0]);
  fs.symlinkSync(roots[0], alias);
  expect(matchesTestRoot(alias, roots)).toBe(true);
  fs.writeFileSync(file, turn("regular"));
  const registry = { roots: batch, sessionIds: [] };
  resolve.mockClear();
  await store.ingest(ref, { recordPath: file, live: live() }, registry);
  await store.ingest(ref, {}, registry);
  expect(resolve.mock.calls.filter(([value]) => roots.includes(String(value)))).toHaveLength(0);
});

test("plain readers exclude unauthorized cards before digest, ranking and delivery", async () => {
  fs.writeFileSync(file, turn("ordinary work"));
  await ingest();
  const allowed = authorizedDispatchReader(store, () => auth).list()[0];
  const hidden = Array.from({ length: 12 }, (_, i) => ({
    ...allowed, sessionId: "hidden-" + i, lastHumanMessage: "private material", touchedFiles: ["private.ts"],
    snapshotRef: undefined, accountScope: i % 4 === 0 ? "b" : "a", computerId: i % 4 === 1 ? "remote" : "mac",
    engine: i % 4 === 2 ? "cursor" as const : "cc" as const, authorizationRevision: i % 4 === 3 ? 2 : 3,
  }));
  const reader = (cards: SessionCard[]) => ({ list: () => cards, get: (id: string) => cards.find(c => c.sessionId === id) });
  const req = { taskId: "candidate", workspaceDir: "/work", targetFiles: ["private.ts"], prompt: "continue", handoffAuth: auth };
  const expected = new DispatchDecisionEngine({ snapshots: reader([allowed]) }).decide(req);
  const mixed = reader([...hidden, allowed]);
  const engine = new DispatchDecisionEngine({ snapshots: mixed });
  expect(engine.selectCandidates(req).map(c => c.session.sessionId)).toEqual([ref.sessionId]);
  const result = engine.decide(req);
  expect(result.record.snapshotDigest).toBe(expected.record.snapshotDigest);
  expect(result.selectedSession?.sessionId).toBe(ref.sessionId);
  expect(result.candidates).toEqual(expected.candidates);
  expect(JSON.stringify(result)).not.toMatch(/private material|hidden-|private\.ts/);
  expect(engine.getRecord(result.record.dispatchId)).toBeUndefined();
  expect(engine.listRecords()).toEqual([]);
  const noScope = { ...req, handoffAuth: undefined, handoffEvidence: handoff(0) };
  expect(engine.selectCandidates(noScope)).toEqual([]);
  expect(engine.decide(noScope)).toMatchObject({ status: "target_unavailable", candidates: [], record: { candidates: [] } });
  const scoped = new DispatchDecisionEngine({ snapshots: mixed, authScope: () => auth });
  expect(scoped.decide(req).candidates).toEqual(expected.candidates);
  expect(JSON.stringify(scoped.listRecords())).not.toMatch(/hidden-|private\.ts/);
});

test("rejected replay has no original target, task, matched paths or usage metadata", async () => {
  fs.writeFileSync(file, turn("private notes"));
  await ingest();
  const engine = dispatcher(() => auth);
  const dispatchId = "shared-id";
  expect(engine.decide({ ...request, taskId: "private-task", dispatchId }).record.candidates).toHaveLength(1);
  engine.recordOutcome(dispatchId, { accepted: false, reworkReason: "private issue", actual: 777 });
  const other = dispatcher(() => ({ ...auth, accountScope: "other" }));
  const denied = other.decide({ dispatchId, taskId: "current", workspaceDir: "/new", prompt: "new" });
  expect(denied).toMatchObject({ status: "target_unavailable", selectedSession: null, candidates: [], record: {
    taskId: "current", candidates: [], snapshotDigest: "", requestedSessionId: null, selectedSessionId: null,
    estimate: null, estimatedTokens: null, actualTokens: null, shadowAdvice: null, outcome: null,
  } });
  expect(JSON.stringify(denied)).not.toMatch(/private|native|accountScope|targetRef|sourceRef|authorizationRevision/);
});

test.each(["working", "waiting_user"] as const)("partial runtime releases holds after %s", async state => {
  const r = { ...ref, engine: "pi" as const };
  await store.ingest(r, { live: live(r), workspaceDir: "/work" });
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  await store.ingest(r, { live: { ...live(r), state } });
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  await store.ingest(r, { live: live(r) });
  const restored = dispatcher(() => auth);
  expect(restored.drainNextIfIdle(r.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(restored.queuedForSession(r.sessionId)).toEqual([]);
});

test.each([
  ["Never share this password:\nexampleValue123", "password:\n[redacted]"],
  ["Never share this password:\n\nexampleValue123\nmorePrivateValue", "password:\n[redacted]"],
  ["Never log https://user:exampleValue123@host.test", "https://[redacted]@host.test"],
])("protected secrets stay out of delivery and persisted data for %s", async (limit, expected) => {
  fs.writeFileSync(file, turn(limit));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const engine = dispatcher(() => auth);
  const result = engine.decide({ ...request, prompt: "Continue proxy_key='proxyValue' https://other:anotherValue@host.test", handoffEvidence: handoff() });
  expect(result.status).toBe("queued");
  const queued = engine.queuedForSession(ref.sessionId)[0];
  expect(queued.prompt).toContain(expected);
  await ingest();
  const send = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, send)?.status).toBe("dispatched");
  for (const text of [queued.prompt, result.decoratedPrompt, JSON.stringify(send.mock.calls), fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
    expect(text).not.toMatch(/exampleValue123|morePrivateValue|proxyValue|anotherValue|user:/);
    expect(text).toContain("https://[redacted]@host.test");
  }
});

test("blank lines before extensionless objects preserve the entire protected instruction", async () => {
  const limit = "Never edit:\n\nREADME\nLICENSE";
  fs.writeFileSync(file, turn(limit + "\n\nPlease deploy"));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(limit);
  expect(result.decoratedPrompt).not.toContain("deploy");
});

test.each(["Never edit:", "禁止删除：", "Never share this password:"])("incomplete constraint %s cannot be forwarded", async limit => {
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const deliver = vi.fn();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("target_unavailable");
  expect(result.reason).toContain("protected_evidence_incomplete");
  expect(deliver).not.toHaveBeenCalled();
});

test.each(['"', "'"])("quoted credentials spanning lines stay out of dispatch and ledger with %s", async quote => {
  const limit = "Never share password: " + quote + "firstPrivate\nsecondPrivate" + quote;
  expect(extractSessionClues(limit).constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(limit));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const engine = dispatcher(() => auth);
  const result = engine.decide({ ...request, prompt: 'Continue\ntoken="requestOne\nrequestTwo"', handoffEvidence: handoff() });
  expect(result.status).toBe("queued");
  const queue = engine.queuedForSession(ref.sessionId);
  expect(queue[0].prompt).toContain("Never share password: [redacted]");
  await ingest();
  const send = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, send)?.status).toBe("dispatched");
  for (const value of [result.decoratedPrompt, JSON.stringify(queue), JSON.stringify(send.mock.calls),
    fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
    expect(value).not.toMatch(/firstPrivate|secondPrivate|requestOne|requestTwo/);
    expect(value).toContain("[redacted]");
  }
});

test.each(["request", "source", "next-line"])("unterminated quoted credential in %s rejects handoff before persistence", async where => {
  const invalid = 'Never share password:' + (where === "next-line" ? "\n  " : " ") + '"unclosedFirst\nunclosedSecond';
  fs.writeFileSync(file, turn(where === "request" ? "Keep user.ts" : invalid));
  await ingest();
  const deliver = vi.fn();
  const result = dispatcher(() => auth).decide({ ...request, deliver, prompt: where === "request" ? invalid : "privateBody",
    handoffEvidence: handoff() });
  expect(result).toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/unclosedFirst|unclosedSecond|privateBody/);
});

test.each(["  ", "    "])("a plain password does not swallow an independent limit at indent %j", async spaces => {
  const password = "Never share credentials:\n  password:\n" + spaces + "secretValue123";
  const limit = "Never edit user.ts";
  const content = password + "\n" + spaces + limit;
  expect(extractSessionClues(content).constraints).toEqual([password, limit]);
  fs.writeFileSync(file, turn(content));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(2) });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(limit);
  expect(result.decoratedPrompt).not.toContain("secretValue123");
});

test("missing authorization leaves only a content-free refusal across ledger restart and ordinary retry", async () => {
  fs.writeFileSync(file, turn("Never reveal priorPrivate"));
  await ingest();
  const openEngine = () => new DispatchDecisionEngine({ snapshots: { list: () => [], get: () => undefined },
    ledger: new Ledger(path.join(dir, "refusal.log")) });
  const req = { ...request, dispatchId: "refused", prompt: "privateNewTask" };
  const result = openEngine().decide({ ...req, handoffEvidence: handoff() });
  expect(result).toMatchObject({ status: "target_unavailable", reason: "missing_auth", decoratedPrompt: "",
    record: { selectedSessionId: null, candidates: [], provenanceBanner: "", decoratedPrompt: "" } });
  const restored = openEngine();
  expect(restored.getRecord(req.dispatchId)?.decoratedPrompt).toBe("");
  expect(restored.decide(req)).toMatchObject({ status: "target_unavailable", decoratedPrompt: "" });
  expect(fs.readFileSync(path.join(dir, "refusal.log"), "utf8")).not.toMatch(/privateNewTask|priorPrivate/);
});

test("same-id partial holds are isolated by account through ledger replay", async () => {
  const send = vi.fn(() => ({ status: "delivered" as const }));
  for (const accountScope of ["a", "b"]) {
    const r = { ...ref, engine: "pi" as const, accountScope };
    await store.ingest(r, { live: live(r), workspaceDir: "/work" });
    const engine = dispatcher(() => ({ ...auth, accountScope }));
    expect(engine.decide({ ...request, deliver: send }).status).toBe("dispatched");
  }
  expect(send).toHaveBeenCalledTimes(2);
  expect(dispatcher(() => auth).decide({ ...request, deliver: send }).status).toBe("queued");
  expect(send).toHaveBeenCalledTimes(2);
});

test("blank-separated extensionless objects survive without absorbing another paragraph", async () => {
  const limit = "Never edit:\nLICENSE\n\nREADME\n\nMakefile\n\nDockerfile\n\nsrc/auth/";
  expect(extractSessionClues(limit + "\n\nPlease deploy now").constraints).toEqual([limit]);
  expect(extractSessionClues(limit + "\n\n禁止删除：\nuser.ts").constraints).toEqual([limit, "禁止删除：\nuser.ts"]);
  fs.writeFileSync(file, turn(limit));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() }).decoratedPrompt).toContain(limit);
});

test("plain credential scalars redact the full value without discarding explicit file constraints", async () => {
  const rules = [
    "Never share credentials:\n  password: phrase with spaces\n  - api_key: privateOne, privateTwo, privateThree",
    "Never use api_key=abc123 when editing config.ts",
    "Never share token=hiddenWord, trailingWord and moreWords",
  ];
  fs.writeFileSync(file, turn(rules.join("\n\n")));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const engine = dispatcher(() => auth);
  const result = engine.decide({ ...request, prompt: "Continue\npassword: clientPhrase with clientSpaces\ntoken: $VAR trailingWord\nsecret: ,privateOne\napi_key: ${ENV_NAME}", handoffEvidence: handoff(3) });
  expect(result.status).toBe("queued");
  const queued = engine.queuedForSession(ref.sessionId)[0];
  expect(queued.prompt).toContain("Never share credentials:\n  password: [redacted]\n  - api_key: [redacted]");
  expect(queued.prompt).toContain("token: [redacted]\nsecret: [redacted]\napi_key: ${ENV_NAME}");
  expect(queued.prompt).toContain("Never use api_key=[redacted] when editing config.ts");
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  for (const text of [result.decoratedPrompt, JSON.stringify(queued), JSON.stringify(deliver.mock.calls),
    fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
    expect(text).not.toMatch(/phrase|spaces|privateOne|privateTwo|privateThree|abc123|hiddenWord|trailingWord|moreWords/i);
  }
});

test("ordinary immediate dispatch delivers the prompt without persisting it in records or recorder artifacts", async () => {
  const recorder = new RunRecorder(path.join(dir, "run"));
  const prompt = "Execute with password=plainSecret999";
  const snapshots = { list: () => [], get: () => undefined, stateEpoch: () => 0 };
  try {
    for (const ledger of [new Ledger(path.join(dir, "queue.log")), recorder.ledger]) {
      const engine = new DispatchDecisionEngine({ snapshots, ledger });
      let session = 0;
      const deliver = vi.fn(() => ({ status: "delivered" as const, computerId: "mac", sessionId: "new-" + ++session }));
      const req = { taskId: "immediate", computerId: "mac", workspaceDir: "/work", prompt, deliver };
      const sync = engine.decide({ ...req, dispatchId: "sync" });
      const asyncResult = await engine.decideAsync({ ...req, dispatchId: "async" });
      for (const result of [sync, asyncResult]) {
        expect(result.status).toBe("dispatched");
        expect(result.decoratedPrompt).toContain(prompt);
        expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.decoratedPrompt }));
        expect(result.record).not.toHaveProperty("decoratedPrompt");
        expect(engine.getRecord(result.record.dispatchId)).not.toHaveProperty("decoratedPrompt");
      }
      const restored = new DispatchDecisionEngine({ snapshots, ledger: new Ledger(ledger.file!) });
      expect(restored.decide({ ...req, dispatchId: "sync" }).decoratedPrompt).toBe(sync.decoratedPrompt);
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(fs.readFileSync(ledger.file!, "utf8")).not.toContain("plainSecret999");
    }
  } finally { recorder.close(); }
  const artifact = fs.readFileSync(path.join(recorder.dir, "dispatches.jsonl"), "utf8");
  expect(artifact).toContain("dispatched");
  expect(artifact).not.toContain("plainSecret999");
});

test("lists include lowercase directories and paths with spaces across blank lines", async () => {
  const limit = "Never edit:\nREADME\n\ndocs\n\nsrc\nmy file.ts\ndocs/my spec.md\nsrc dir/";
  for (const suffix of ["Please deploy now.", "Please edit other.ts", "Thanks", "done", "OK", "notes", "summary"]) {
    expect(extractSessionClues(limit + "\n\n" + suffix).constraints).toEqual([limit]);
  }
  const other = "禁止删除：\nsettings.json";
  expect(extractSessionClues(limit + "\n\n" + other).constraints).toEqual([limit, other]);
  fs.writeFileSync(file, turn(limit + "\n\nPlease deploy now."));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.decoratedPrompt).toContain(limit);
  expect(result.decoratedPrompt).not.toContain("deploy");
});

test("runtime-only heartbeats keep the hold until an unpolled activity cycle survives restart", async () => {
  const r = { ...ref, engine: "pi" as const };
  const observe = async (state: "idle" | "working") => {
    now += 1000;
    await store.ingest(r, { workspaceDir: "/work", live: { ...live(r), state } });
    return authorizedDispatchReader(store, () => auth).get(r.sessionId)?.activityVersion;
  };
  const initial = await observe("idle");
  expect(initial).toBe(1);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const engine = dispatcher(() => auth);
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(await observe("idle")).toBe(initial);
  await store.ingest(r, {});
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  expect(dispatcher(() => auth).drainNextIfIdle(r.sessionId, deliver)).toBeNull();
  await store.ingest(r, { live: { ...live(r), state: "working", observedAt: now + 1 } });
  now += 2;
  await store.ingest(r, { live: live(r) });
  store.close();
  store = open();
  expect(await observe("idle")).toBe(3);
  const restored = dispatcher(() => auth);
  expect(restored.drainNextIfIdle(r.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test("explicit partial pins retain known hot cache without inventing a token estimate", async () => {
  fs.writeFileSync(file, line({ type: "assistant", timestamp: now, cwd: "/work", message: { stop_reason: "end_turn" } }));
  expect(await ingest()).toMatchObject({ readStatus: "partial", contextTokens: null, cacheState: "hot" });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher(() => auth).decide({ ...request, deliver })).toMatchObject({
    status: "dispatched", action: "resume_hot", selectedSession: { cacheState: "hot" },
    record: { action: "resume_hot", estimatedTokens: null, estimate: null },
  });
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ action: "resume_hot" }));
});

test("plain inline credential continuations and empty URL usernames are masked through replay", async () => {
  const limit = "Never share credentials:\n  password: firstPart\n    secondPart\n\n    thirdPart";
  expect(extractSessionClues(limit).constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(limit + "\nNever log redis://:samplePassword@localhost:6379/0 or https://user@host"));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const req = { ...request, dispatchId: "masked", prompt: "Continue\napi_key: firstPart\n  secondPart", handoffEvidence: handoff(2) };
  const queued = dispatcher(() => auth).decide(req);
  expect(queued.status).toBe("queued");
  const restored = dispatcher(() => auth);
  expect(restored.getRecord(req.dispatchId)?.decoratedPrompt).toBe(queued.decoratedPrompt);
  await ingest();
  let sent = "";
  const drained = restored.drainNextIfIdle(ref.sessionId, message => {
    sent = message.decoratedPrompt;
    return { status: "delivered" };
  });
  expect(drained?.status).toBe("dispatched");
  expect(dispatcher(() => auth).decide(req).decoratedPrompt).toBe(sent);
  for (const text of [queued.decoratedPrompt, sent, drained!.record.decoratedPrompt!, fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
    expect(text).toContain("password: [redacted]");
    expect(text).toContain("redis://[redacted]@localhost:6379/0 or https://[redacted]@host");
    expect(text).not.toContain("https://user@");
    expect(text).not.toMatch(/firstPart|secondPart|thirdPart|samplePassword/);
  }
});

test.each([
  [" and never delete records.db", "never delete records.db"],
  [", do not edit records.db", "do not edit records.db"],
  [" and never delete records.db when editing config.ts", "never delete records.db when editing config.ts"],
  ["并且禁止删除 records.db", "禁止删除 records.db"],
  [" but must preserve records.db and never share password=morePrivate", "must preserve records.db and never share password=[redacted]"],
])("redaction keeps bounded constraints in %s", async (suffix, expected) => {
  fs.writeFileSync(file, turn("Never share token=firstPart" + suffix));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, prompt: "password: firstPart and never delete config.ts", handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(expected);
  expect(result.decoratedPrompt).toContain("password: [redacted] and never delete config.ts");
  expect(result.decoratedPrompt).not.toMatch(/firstPart|morePrivate/);
});

test.each([
  "Never share token=firstPart secondPart and never delete records.db",
  "Never share credentials:\n  password: firstPart secondPart and never delete records.db",
  "Never share credentials:\n  password: firstPart\n    secondPart\n\n    Keep records.db",
  "Never share credentials:\n  password: firstPart\n    - secondPart",
  "Never share credentials:\n  password: firstPart\n    nested: secondPart",
  "Never share credentials:\n  password: |\n    firstPart\n    never delete records.db",
])("ambiguous credential boundaries refuse handoff for %s", async limit => {
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result).toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/firstPart|secondPart/);
});

test("metadata changes cannot acknowledge delivery but native activity releases the hold", async () => {
  fs.writeFileSync(file, turn("first"));
  await ingest();
  const decision = dispatcher(() => auth).decide(request);
  expect(decision.status).toBe("dispatched");
  for (const metadata of [{ title: "renamed" }, { origin: "sidebar" }, { workItemId: "new" }]) {
    store.close();
    store = open();
    await store.ingest(ref, metadata);
    expect(store.getActivityVersion(ref)).toBe(1);
  }
  store.close();
  store = open();
  const engine = dispatcher(() => auth);
  expect(engine.decide(request).status).toBe("queued");
  expect(engine.drainNextIfIdle(ref.sessionId)).toBeNull();
  fs.appendFileSync(file, turn("second"));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(engine.drainNextIfIdle(ref.sessionId)?.status).toBe("dispatched");
});

test("ordinary queued prompts stay in the execution payload through drain and ledger replay", async () => {
  fs.writeFileSync(file, turn("first"));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const recorder = new RunRecorder(path.join(dir, "run"));
  const snapshots = authorizedDispatchReader(store, () => auth);
  const engine = () => new DispatchDecisionEngine({ snapshots, ledger: recorder.ledger });
  const req = { ...request, prompt: "Execute password=queuePrivate", dispatchId: "ordinary" };
  try {
    const queued = engine().decide(req);
    expect(queued.status).toBe("queued");
    expect(queued.record).not.toHaveProperty("decoratedPrompt");
    const restored = engine();
    expect(restored.getRecord(req.dispatchId)).not.toHaveProperty("decoratedPrompt");
    expect(restored.queuedForSession(ref.sessionId)[0].prompt).toBe(req.prompt);
    await ingest();
    let sent = "";
    const drained = restored.drainNextIfIdle(ref.sessionId, message => {
      sent = message.decoratedPrompt;
      return { status: "delivered" };
    });
    expect(sent).toContain(req.prompt);
    expect(drained?.status).toBe("dispatched");
    expect(drained?.record).not.toHaveProperty("decoratedPrompt");
    const replay = new DispatchDecisionEngine({ snapshots, ledger: new Ledger(recorder.ledger.file!) });
    expect(replay.getRecord(req.dispatchId)).not.toHaveProperty("decoratedPrompt");
    expect(replay.decide(req).decoratedPrompt).toBe(sent);
  } finally { recorder.close(); }
  const artifact = fs.readFileSync(path.join(recorder.dir, "dispatches.jsonl"), "utf8");
  expect(artifact).toContain("queued");
  expect(artifact).toContain("dispatched");
  expect(artifact).not.toContain("queuePrivate");
});

test("a late native launch directory overrides the inferred workspace after an empty read", async () => {
  const launch = path.join(dir, "testing");
  fs.mkdirSync(launch);
  const registry = { roots: [launch], sessionIds: [] };
  fs.writeFileSync(file, "");
  expect(await store.ingest(ref, { recordPath: file, workspaceDir: "/work", live: live() }, registry)).toMatchObject({ workspaceDir: "/work" });
  fs.appendFileSync(file, turn("first", now, "5m", launch) + turn("second"));
  expect(await store.ingest(ref, {}, registry)).toBeUndefined();
  store.close();
  store = open();
  expect(snapshot()).toMatchObject({ cards: [], excludedTestCount: 1 });
});

test.each(["    - ", "  * ", "    1. "])("credential lists using %j never reach the queue, ledger or delivery", async marker => {
  const rule = "Never share credentials:\n  token:\n" + marker + "demoSecret1\n\n" + marker + "demoSecret2";
  expect(extractSessionClues(rule).constraints).toEqual([rule]);
  fs.writeFileSync(file, turn(rule + "\nNever edit:\n- a.ts"));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const decision = dispatcher(() => auth).decide({ ...request, prompt: "Continue\nSECRET_KEY:\n- promptSecret", handoffEvidence: handoff(2) });
  expect(decision.status).toBe("queued");
  expect(decision.decoratedPrompt).toContain("Never share credentials:\n  token: [redacted]");
  expect(decision.decoratedPrompt).toContain("Never edit:\n- a.ts");
  await ingest();
  let delivered = "";
  const drained = dispatcher(() => auth).drainNextIfIdle(ref.sessionId, message => {
    delivered = message.decoratedPrompt;
    return { status: "delivered" };
  });
  expect(drained?.status).toBe("dispatched");
  expect(delivered).toContain("SECRET_KEY: [redacted]");
  for (const text of [decision.decoratedPrompt, delivered, fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
    expect(text).not.toMatch(/demoSecret|promptSecret/);
  }
});

test.each(["never edit README", "配置.json", "src/lib", "nested: demoSecret2", "Keep config.ts"])(
  "ambiguous credential list item %s refuses the entire handoff", async item => {
    fs.writeFileSync(file, turn("Never share credentials:\n  token:\n    - demoSecret1\n    - " + item));
    await ingest();
    const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(result).toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("demoSecret");
  });

test("sensitive environment keys are masked without matching ordinary key names", async () => {
  const keys = ["SECRET_KEY", "DJANGO_SECRET_KEY", "JWT_SECRET_KEY", "SIGNING_KEY", "ENCRYPTION_KEY", "MASTER_KEY", "PASSPHRASE"];
  const limits = keys.map(key => "Never publish " + key + "=sample12345");
  const plain = "Keep primary_key=one public_key=two sort_key=three cache_key=four";
  fs.writeFileSync(file, turn([...limits, plain].join("\n")));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(limits.length + 1) });
  expect(result.status).toBe("dispatched");
  for (const key of keys) expect(result.decoratedPrompt).toContain(key + "=[redacted]");
  expect(result.decoratedPrompt).toContain(plain);
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("sample12345");
});

test.each([" or delete data.db", ", and edit foo.ts", " nor drop table records", "或删除配置.json", "以及修改文件.ts"])(
  "redaction preserves a shared prohibition before %s", async suffix => {
    fs.writeFileSync(file, turn("Never publish token=sample1" + suffix));
    await ingest();
    const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(result.decoratedPrompt).toContain("Never publish token=[redacted]" + suffix);
    expect(result.record.decoratedPrompt).not.toContain("sample1");
  });

test.each([" part2 or delete data.db", " and hiddenSecret", " or edit", ", or hiddenSecret", " or delete data.db extraSecret"])(
  "an ambiguous conjunction after a secret refuses dispatch for %s", async suffix => {
    fs.writeFileSync(file, turn("Never share token=alpha" + suffix));
    await ingest();
    const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(result).toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/alpha|part2|hiddenSecret|extraSecret/);
  });

test("Unicode filenames stay in the protected list without absorbing the next instruction", async () => {
  const rule = "禁止修改：\nREADME\n配置.json\nLICENSE\n文档/说明.文本\ncafé.ts";
  for (const ending of ["谢谢", "继续", "请部署应用", "Please deploy now."]) {
    expect(extractSessionClues(rule + "\n" + ending).constraints).toEqual([rule]);
  }
  expect(extractSessionClues(rule + "\nv1.2.3.").mentionedFiles).toEqual(["配置.json", "文档/说明.文本", "café.ts"]);
  fs.writeFileSync(file, turn(rule + "\n谢谢"));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.decoratedPrompt).toContain(rule);
  expect(result.decoratedPrompt).not.toContain("谢谢");
});

test("native metadata appends cannot acknowledge delivery or release a queued task", async () => {
  fs.writeFileSync(file, turn("first"));
  await ingest();
  const engine = dispatcher(() => auth);
  expect(engine.decide(request).status).toBe("dispatched");
  expect(engine.decide(request).status).toBe("queued");
  for (const entry of [{ type: "custom-title", customTitle: "new title" }, { type: "summary", cwd: "/other" }]) {
    fs.appendFileSync(file, line({ ...entry, sessionId: ref.sessionId, timestamp: ++now }));
    await ingest();
    expect(store.getActivityVersion(ref)).toBe(1);
    expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId)).toBeNull();
  }
  fs.appendFileSync(file, turn("second"));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId)?.status).toBe("dispatched");
});

test("legacy versions migrate once and cold dispatch reads never unpack checkpoint blobs", async () => {
  fs.writeFileSync(file, turn("first"));
  await ingest();
  fs.appendFileSync(file, turn("second"));
  await ingest();
  const other = { ...ref, sessionId: "other" };
  await store.ingest(other, { live: live(other), workspaceDir: "/work" });
  store.close();
  const legacy = new DatabaseSync(dbPath);
  try { legacy.exec("ALTER TABLE snapshots_v2 DROP COLUMN activityVersion; ALTER TABLE snapshots_v2 DROP COLUMN visibleDigest"); }
  finally { legacy.close(); }
  store = open();
  expect(store.getActivityVersion(ref)).toBe(2);
  store.close();
  const db = new DatabaseSync(dbPath);
  try {
    expect(db.prepare("SELECT activityVersion FROM snapshots_v2 WHERE session=?").get(ref.sessionId)?.activityVersion).toBe(2);
    db.exec("UPDATE snapshots_v2 SET state=x'00'");
    store = open();
    const reader = authorizedDispatchReader(store, () => auth);
    expect(reader.list().map(card => card.sessionId)).toEqual([ref.sessionId]);
    expect(reader.get(other.sessionId)?.activityVersion).toBe(1);
    db.prepare("UPDATE snapshots_v2 SET card='invalid' WHERE session=?").run(other.sessionId);
    expect(reader.get(ref.sessionId)?.activityVersion).toBe(2);
    expect(store.getActivityVersion(ref)).toBe(2);
  } finally { db.close(); }
});

test("natural language credential keys are masked through queue, delivery and replay", async () => {
  const keys = ["API key", "secret key", "private key", "access key", "auth token", "access token",
    "client secret", "bearer token", "signing\tkey"];
  const plain = "Keep primary key: id, public key: pub, foreign key: user_id";
  fs.writeFileSync(file, turn([...keys.map(key => "Never reveal the " + key + ": samplePrivate123"), plain].join("\n")));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const result = dispatcher(() => auth).decide({ ...request, prompt: "Continue\nAPI key: otherPrivate456",
    handoffEvidence: handoff(keys.length + 1) });
  expect(result.status).toBe("queued");
  expect(result.decoratedPrompt).toContain(plain);
  for (const key of keys) expect(result.decoratedPrompt).toContain(key + ": [redacted]");
  await ingest();
  let sent = "";
  const drained = dispatcher(() => auth).drainNextIfIdle(ref.sessionId, message => {
    sent = message.decoratedPrompt;
    return { status: "delivered" };
  });
  expect(drained?.status).toBe("dispatched");
  expect(sent).toContain("API key: [redacted]");
  for (const text of [sent, result.decoratedPrompt, fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
    expect(text).not.toContain("token=__");
      expect(text).not.toMatch(/samplePrivate123|otherPrivate456/);
  }
});

test.each([false, true])("temporary read failures retain the last valid baseline with new turn during outage=%s", async changed => {
  const original = turn("Never delete old.ts") + turn("second");
  fs.writeFileSync(file, original);
  await ingest();
  const engine = dispatcher(() => auth);
  expect(engine.decide(request).status).toBe("dispatched");
  expect(engine.decide(request).status).toBe("queued");
  fs.unlinkSync(file);
  for (let n = 0; n < 2; n++) {
    expect(await ingest()).toMatchObject({ readStatus: "unreadable" });
    expect(store.getActivityVersion(ref)).toBe(1);
    expect(evidence()).toMatchObject({ status: "ok", slice: { protectedItemsOmitted: true, items: [] } });
    store.close();
    store = open();
  }
  fs.writeFileSync(file, original + (changed ? turn("third") : ""));
  await ingest();
  const restored = dispatcher(() => auth);
  if (!changed) {
    expect(store.getActivityVersion(ref)).toBe(1);
    expect(restored.drainNextIfIdle(ref.sessionId)).toBeNull();
    fs.appendFileSync(file, turn("third"));
    await ingest();
  }
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(restored.drainNextIfIdle(ref.sessionId)?.status).toBe("dispatched");
});

test("runtime transitions during read failures still count as activity", async () => {
  fs.writeFileSync(file, turn("first"));
  await ingest();
  fs.renameSync(file, file + ".moved");
  await store.ingest(ref, { live: { ...live(), state: "working" } });
  expect(store.getActivityVersion(ref)).toBe(2);
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(3);
  fs.renameSync(file + ".moved", file);
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(3);
});

test("mixed inline code and ordinary paths preserve the entire protected list", async () => {
  const limit = "Never edit:\nconfig.ts\n`private.ts`\nmore.ts\n`文档/项目 说明.md`";
  expect(extractSessionClues(limit + "\nPlease deploy now.").constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(limit));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() }).decoratedPrompt).toContain(limit);
});

test.each(["`private.ts", "`token=unsafeValue`", "`edit a.ts; delete b.ts`"])("ambiguous inline path %s blocks partial forwarding", async item => {
  fs.writeFileSync(file, turn("Never edit:\nconfig.ts\n" + item + "\nmore.ts"));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() })).toMatchObject({
    status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
});

test("unscoped four-part legacy holds survive upgrade until new activity", async () => {
  fs.writeFileSync(file, turn("first"));
  await ingest();
  const ledger = new Ledger(path.join(dir, "queue.log"));
  ledger.append("dispatch.commit", { record: { dispatchId: "old", taskId: "previous", status: "dispatched",
    computerId: ref.computerId, engine: ref.engine, selectedSessionId: ref.sessionId },
    hold: { sessionId: ref.sessionId, signature: "1:idle_open:" + now + ":" } }, now);
  expect(dispatcher(() => auth).decide(request).status).toBe("queued");
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId)).toBeNull();
  fs.appendFileSync(file, turn("second"));
  await ingest();
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId)?.status).toBe("dispatched");
  expect(dispatcher(() => auth).decide(request).status).toBe("queued");
});

test("revoked settlement remains parseable while caller and replay cannot recover the task", async () => {
  fs.writeFileSync(file, turn("first"));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const recorder = new RunRecorder(path.join(dir, "run"));
  let scope = auth;
  const req = { ...request, dispatchId: "revoked", taskId: "original-task", prompt: "privatePayload" };
  try {
    const engine = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(store, () => scope), ledger: recorder.ledger });
    expect(engine.decide(req).status).toBe("queued");
    scope = { ...auth, currentAuthorizationRevision: 4 };
    const result = engine.drainNextIfIdle(ref.sessionId);
    expect(result).toMatchObject({ item: { taskId: "", sessionId: "", prompt: "" }, record: { taskId: "", decoratedPrompt: "" } });
    expect(JSON.stringify(result)).not.toMatch(/original-task|privatePayload/);
    expect(engine.getRecord(req.dispatchId)).toBeUndefined();
  } finally { recorder.close(); }
  const restored = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(store, () => auth),
    ledger: new Ledger(recorder.ledger.file!) });
  expect(restored.getRecord(req.dispatchId)).toBeUndefined();
  expect(loadRunArtifacts(recorder.dir).dispatches).toMatchObject([{ taskId: req.taskId, status: "target_unavailable" }]);
  expect(fs.readFileSync(path.join(recorder.dir, "dispatches.jsonl"), "utf8")).not.toContain(req.prompt);
});

test("restoring the same file preserves non-transcript shell facts without acknowledging a dispatch", async () => {
  fs.writeFileSync(file, turn("build"));
  const peer = { ...ref, engine: "codex" as const };
  await store.ingest(ref, { recordPath: file, live: live(), shellObservation: {
    turnStart: 0, turnEnd: 5, changedFiles: ["out.js"],
    concurrentSessions: [{ ref: peer, workspaceDir: "/work", activeFrom: 1, activeTo: 2 }],
  } });
  const before = store.get(ref);
  expect(before).toMatchObject({ ambiguousFiles: [{ path: "/work/out.js" }] });
  const engine = dispatcher(() => auth);
  expect(engine.decide(request).status).toBe("dispatched");
  expect(engine.decide(request).status).toBe("queued");
  await store.ingest(ref, { recordPath: null });
  store.close();
  store = open();
  expect(await ingest()).toMatchObject({ ambiguousFiles: [{ path: "/work/out.js" }] });
  expect(store.getActivityVersion(ref)).toBe(1);
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId)).toBeNull();
});

test("async delivery keeps the original revision when the host mutates its authority in place", async () => {
  fs.writeFileSync(file, turn("Never delete private.ts"));
  await ingest();
  const mutable = { ...auth, authorizedComputerIds: [...auth.authorizedComputerIds], authorizedEngines: [...auth.authorizedEngines] };
  const engine = dispatcher(() => mutable);
  const req = { ...request, dispatchId: "async-scope", handoffEvidence: handoff() };
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const pending = engine.decideAsync({ ...req, deliver: async () => {
    await gate;
    return { status: "delivered" };
  } });
  expect(engine.getRecord(req.dispatchId)).toMatchObject({ status: "delivery_uncertain", authorizationRevision: 3 });
  mutable.currentAuthorizationRevision++;
  mutable.authorizedComputerIds.splice(0);
  mutable.authorizedEngines.splice(0);
  finish();
  const decision = await pending;
  expect(decision).toMatchObject({ status: "dispatched", record: { authorizationRevision: 3, targetRef: ref, sourceRef: ref } });
  mutable.authorizedComputerIds.push(...auth.authorizedComputerIds);
  mutable.authorizedEngines.push(...auth.authorizedEngines);
  for (const reader of [engine, dispatcher(() => mutable)]) {
    expect(reader.getRecord(req.dispatchId)).toBeUndefined();
    expect(reader.listRecords()).toEqual([]);
    expect(reader.decide(req)).toMatchObject({ status: "target_unavailable", decoratedPrompt: "" });
  }
  expect(dispatcher(() => auth).getRecord(req.dispatchId)?.decoratedPrompt).toContain("Never delete private.ts");
});

test("URL userinfo is masked with empty or absent passwords without modifying scoped package paths", async () => {
  const limit = "Never use https://myPrivateToken@github.com/org/name.git or https://tok:@example.com/repo.git";
  const scoped = "https://registry.example.org/@scope/pkg";
  fs.writeFileSync(file, turn(limit));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const engine = dispatcher(() => auth);
  const decision = engine.decide({ ...request, prompt: "Use " + scoped + " instead of https://urlOnlyPrivate@host/repo", handoffEvidence: handoff() });
  expect(decision.status).toBe("queued");
  const queued = engine.queuedForSession(ref.sessionId)[0];
  await ingest();
  let sent = "";
  const drained = dispatcher(() => auth).drainNextIfIdle(ref.sessionId, message => {
    sent = message.decoratedPrompt;
    return { status: "delivered" };
  });
  expect(drained?.status).toBe("dispatched");
  for (const text of [decision.decoratedPrompt, queued.prompt, sent, fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
    expect(text).toContain("Never use https://[redacted]@github.com/org/name.git or https://[redacted]@example.com/repo.git");
    expect(text).toContain(scoped);
    expect(text).toContain("https://[redacted]@host/repo");
    expect(text).not.toMatch(/myPrivateToken|tok:@|urlOnlyPrivate/);
  }
});

test.each([
  "Only use token=abc for staging",
  "Never use token=abc during migration",
  "Never publish token=abc for staging when editing config.ts",
  "仅使用 token=abc 在测试环境",
  "Never log password=abc outside production",
])("ambiguous usage qualifiers reject the handoff instead of losing scope: %s", async limit => {
  fs.writeFileSync(file, turn(limit));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: false, reason: "protected_evidence_incomplete" });
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result).toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("token=abc");
});

test.each(["mtime", "outage", "checkpoint", "legacy"])("external shell facts survive a native %s rebuild without releasing a hold", async mode => {
  fs.writeFileSync(file, turn("build") + turn("check"));
  const peer = { ...ref, engine: "codex" as const };
  const shellObservation = { turnStart: 1, turnEnd: 5, explicitFiles: ["owned.ts"], changedFiles: ["shared.ts"],
    concurrentSessions: [{ ref: peer, workspaceDir: "/work", activeFrom: 2, activeTo: 4 }] };
  const expected = { touchedFiles: ["/work/owned.ts"], ambiguousFiles: [{ path: "/work/shared.ts", candidateRefs: [ref, peer] }] };
  expect(await store.ingest(ref, { recordPath: file, live: live(), shellObservation })).toMatchObject(expected);
  const engine = dispatcher(() => auth);
  expect(engine.decide(request).status).toBe("dispatched");
  expect(engine.decide(request).status).toBe("queued");
  if (mode === "outage") {
    expect(await store.ingest(ref, { recordPath: null })).toMatchObject({ readStatus: "unreadable" });
    expect(evidence()).toMatchObject({ status: "ok", slice: { protectedItemsOmitted: true, items: [] } });
  }
  store.close();
  if (mode === "checkpoint" || mode === "legacy") {
    const db = new DatabaseSync(dbPath);
    try {
      const row = db.prepare("SELECT state FROM snapshots_v2").get()!;
      const old = deserialize(inflateRawSync(row.state as Uint8Array));
      old.parserVersion = old.cursor.parserVersion = 1;
      if (mode === "legacy") delete old.shell;
      db.prepare("UPDATE snapshots_v2 SET state=?").run(deflateRawSync(serialize(old)));
    } finally { db.close(); }
  } else {
    const later = new Date(now + 3000);
    fs.utimesSync(file, later, later);
  }
  store = open();
  expect(await ingest()).toMatchObject(expected);
  expect(store.getActivityVersion(ref)).toBe(1);
  const restored = dispatcher(() => auth);
  expect(restored.drainNextIfIdle(ref.sessionId)).toBeNull();
  fs.appendFileSync(file, turn("third"));
  expect(await ingest()).toMatchObject(expected);
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(restored.drainNextIfIdle(ref.sessionId)?.status).toBe("dispatched");
});

test("glob and dynamic route paths retain all later list entries without absorbing emphasis", async () => {
  const rule = "Do not modify:\nREADME.md\nsrc/**/*.ts\napp/[id]/page.tsx\n*.css\nconfig.yaml";
  for (const text of ["**bold**", "[note]", "Please deploy now."]) {
    expect(extractSessionClues(rule + "\n" + text).constraints).toEqual([rule]);
  }
  fs.writeFileSync(file, turn(rule + "\n**bold**"));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(rule);
  expect(result.decoratedPrompt).not.toContain("**bold**");
});

test.each([
  ["Authorization: Basic dXNlcjpwYXNz", "Authorization: Basic [redacted]"],
  ["Proxy-Authorization: Basic proxyPrivate", "Proxy-Authorization: Basic [redacted]"],
  ["Authorization: Token tokenPrivate", "Authorization: Token [redacted]"],
  ["Authorization: Bearer bearerPrivate", "Authorization: Bearer [redacted]"],
  ['Authorization: Digest username="digestPrivate", realm="private realm", response="digestValue"', "Authorization: Digest [redacted]"],
  ["Authorization:\n  Basic nestedPrivate", "Authorization:\n  [redacted]"],
  ["Authorization: Basic\nlinePrivate", "Authorization: [redacted]\n[redacted]"],
])("authentication header %s is masked through delivery and replay", async (header, masked) => {
  const limit = "Never log " + header;
  fs.writeFileSync(file, turn(limit));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const req = { ...request, dispatchId: "auth-header", prompt: "Continue basic setup\nAuthorization: Basic requestPrivate", handoffEvidence: handoff() };
  const decision = dispatcher(() => auth).decide(req);
  expect(decision.status).toBe("queued");
  const engine = dispatcher(() => auth);
  const queued = engine.queuedForSession(ref.sessionId)[0];
  await ingest();
  let sent = "";
  const drained = engine.drainNextIfIdle(ref.sessionId, message => {
    sent = message.decoratedPrompt;
    return { status: "delivered" };
  });
  expect(drained?.status).toBe("dispatched");
  expect(dispatcher(() => auth).getRecord(req.dispatchId)?.decoratedPrompt).toBe(sent);
  for (const text of [decision.decoratedPrompt, queued.prompt, sent]) {
    expect(text).toContain("Never log " + masked);
    expect(text).toContain("Continue basic setup\nAuthorization: Basic [redacted]");
  }
  for (const text of [decision.decoratedPrompt, JSON.stringify(queued), sent, fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
    expect(text).not.toMatch(/dXNlcjpwYXNz|proxyPrivate|tokenPrivate|bearerPrivate|digestPrivate|private realm|digestValue|nestedPrivate|linePrivate|requestPrivate/);
  }
});

test("ambiguous prose after an authentication header cannot silently change the instruction", async () => {
  fs.writeFileSync(file, turn("Never log Authorization: Basic hiddenPrivate during migration"));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() })).toMatchObject({
    status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("hiddenPrivate");
});

test("an unindented credential ends before the next task paragraph", async () => {
  const task = "Run tests and deploy to staging.";
  const body = "password:\nmyPrivatePass\n\n" + task;
  expect(extractSessionClues("Never share " + body).constraints).toEqual(["Never share password:\nmyPrivatePass"]);
  fs.writeFileSync(file, turn("Never log credentials"));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, prompt: "Continue\n" + body, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain("Continue\npassword:\n[redacted]\n\n" + task);
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("myPrivatePass");
});

test.each(["src/read-only.ts", "app/(marketing)/page.tsx", "src/must/never.ts", "never.json"])(
  "explicit path %s cannot terminate a protected list", async fileName => {
    const limit = "Never edit:\nsrc/a.ts\n" + fileName + "\nsrc/b.ts";
    const body = limit + "\nPlease deploy now.";
    expect(extractSessionClues(body).constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(body));
    await ingest();
    const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(result.decoratedPrompt).toContain(limit);
    expect(result.decoratedPrompt).not.toContain("Please deploy");
  });

test("concurrent shell evidence cannot acknowledge delivery without confirmed activity", async () => {
  fs.writeFileSync(file, turn("first"));
  await ingest();
  const engine = dispatcher(() => auth);
  expect(engine.decide(request).status).toBe("dispatched");
  expect(engine.decide(request).status).toBe("queued");
  const peer = { ...ref, engine: "codex" as const };
  const shellObservation = { turnStart: 1, turnEnd: 5, changedFiles: ["shared.ts"],
    concurrentSessions: [{ ref: peer, workspaceDir: "/work", activeFrom: 2, activeTo: 4 }] };
  expect(await store.ingest(ref, { shellObservation })).toMatchObject({ touchedFiles: [],
    ambiguousFiles: [{ path: "/work/shared.ts", reason: "concurrent_shell" }] });
  expect(store.getActivityVersion(ref)).toBe(1);
  store.close();
  store = open();
  const restored = dispatcher(() => auth);
  expect(restored.drainNextIfIdle(ref.sessionId)).toBeNull();
  expect(restored.queuedForSession(ref.sessionId)).toHaveLength(1);
  await store.ingest(ref, { shellObservation: { ...shellObservation, explicitFiles: ["owned.ts"] } });
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(restored.drainNextIfIdle(ref.sessionId)?.status).toBe("dispatched");
});

test.each(["cc", "pi"] as const)("a stale %s pin waits for observation without revoking its queue", async engine => {
  const r = { ...ref, engine };
  fs.writeFileSync(file, turn("first"));
  const source = engine === "cc" ? { recordPath: file } : { workspaceDir: "/work" };
  await store.ingest(r, { ...source, live: { ...live(r), state: "working" } });
  const queued = dispatcher(() => auth).decide(request);
  expect(queued.status).toBe("queued");
  now += 61000;
  expect(store.get(r)).toMatchObject(engine === "cc" ? { readStatus: "stale" } : { degradedReason: "stale_runtime_only" });
  expect(authorizedDispatchReader(store, () => auth).get(r.sessionId)).toBeUndefined();
  const before = fs.readFileSync(path.join(dir, "queue.log"), "utf8");
  const restored = dispatcher(() => auth);
  expect(restored.drainNextIfIdle(r.sessionId)).toBeNull();
  expect(restored.queuedForSession(r.sessionId)).toHaveLength(1);
  expect(restored.getRecord(queued.record.dispatchId)).toEqual(queued.record);
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).toBe(before);
  await store.ingest(r, { ...source, live: live(r) });
  expect(restored.drainNextIfIdle(r.sessionId)?.status).toBe("dispatched");
  expect(restored.queuedForSession(r.sessionId)).toEqual([]);
});

test("staleness does not override actual revocation of a queued handoff", async () => {
  fs.writeFileSync(file, turn("Never edit private.ts"));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const queued = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(queued.status).toBe("queued");
  now += 61000;
  const revoked = dispatcher(() => ({ ...auth, currentAuthorizationRevision: 4 }));
  const result = revoked.drainNextIfIdle(ref.sessionId);
  expect(result).toMatchObject({ status: "target_unavailable", record: { taskId: "", decoratedPrompt: "" } });
  expect(dispatcher(() => auth).queuedForSession(ref.sessionId)).toEqual([]);
  expect(dispatcher(() => auth).getRecord(queued.record.dispatchId)).toBeUndefined();
});

test("a legacy checkpoint upgraded with appended turns retains only external edits in the shell map", async () => {
  const edit = (name: string) => line({ type: "assistant", timestamp: now, cwd: "/work", message: { content: [
    { type: "tool_use", id: name, name: "Edit", input: { file_path: name } },
  ] } }) + line({ type: "user", timestamp: now, message: { content: [{ type: "tool_result", tool_use_id: name }] } });
  fs.writeFileSync(file, turn("first") + edit("native.ts") + turn("second") + edit("later.ts"));
  const peer = { ...ref, engine: "codex" as const };
  await store.ingest(ref, { recordPath: file, live: live(), shellObservation: {
    turnStart: 1, turnEnd: 5, explicitFiles: ["owned.ts", "later.ts"], changedFiles: ["shared.ts"],
    concurrentSessions: [{ ref: peer, workspaceDir: "/work", activeFrom: 2, activeTo: 4 }],
  } });
  store.close();
  const db = new DatabaseSync(dbPath);
  const read = () => deserialize(inflateRawSync(db.prepare("SELECT state FROM snapshots_v2").get()!.state as Uint8Array));
  try {
    const old = read();
    old.parserVersion = old.cursor.parserVersion = 7;
    delete old.shell;
    db.prepare("UPDATE snapshots_v2 SET state=?").run(deflateRawSync(serialize(old)));
    fs.appendFileSync(file, turn("third"));
    store = open();
    const card = await ingest();
    expect(card).toMatchObject({ turnCount: 3, ambiguousFiles: [{ path: "/work/shared.ts", candidateRefs: [ref, peer] }] });
    expect(card?.readStatus !== "unreadable" && card?.touchedFiles).toEqual(expect.arrayContaining(["/work/owned.ts", "/work/later.ts", "/work/native.ts"]));
    expect([...read().shell.touched.keys()].sort()).toEqual(["/work/later.ts", "/work/owned.ts"]);
  } finally { db.close(); }
});

test.each(["idle", "working"] as const)("a user switch under a null account hides %s handoffs after replay", async state => {
  const owner = { ...auth, userId: "user_a", accountScope: null };
  const other = { ...owner, userId: "user_b" };
  const source = { ...ref, accountScope: null };
  fs.writeFileSync(file, turn("Never edit owner-private.ts"));
  await store.ingest(source, { recordPath: file, live: { ...live(source), state } });
  const digest = store.enumerateAuthorizedSnapshots(owner).snapshotDigest;
  const handoffEvidence: HandoffSourceEvidenceBundle = { evidenceStatus: "from_source_snapshot", sourceRef: source,
    sourceConstraintsHeadCount: 1, sourceTotalConstraintsCount: 1,
    evidenceResult: store.getEvidenceSlice(owner, source, { accountScope: null }, digest, owner.currentAuthorizationRevision) };
  const req = { ...request, taskId: "owner-task", dispatchId: "user-bound", prompt: "owner-request", handoffEvidence };
  let scope = owner;
  const engine = dispatcher(() => scope);
  const decision = engine.decide(req);
  expect(decision.status).toBe(state === "working" ? "queued" : "dispatched");
  expect(decision.record).toMatchObject({ userId: owner.userId, accountScope: null, targetRef: source });
  expect(decision.decoratedPrompt).toContain("Never edit owner-private.ts");
  const replay = dispatcher(() => owner);
  expect(replay.getRecord(req.dispatchId)?.userId).toBe(owner.userId);
  if (state === "working") expect(replay.queuedForSession(source.sessionId)[0]).toMatchObject({ userId: owner.userId });
  scope = other;
  for (const reader of [engine, dispatcher(() => other)]) {
    expect(reader.getRecord(req.dispatchId)).toBeUndefined();
    expect(reader.listRecords()).toEqual([]);
    expect(reader.listRecordsForTask(req.taskId)).toEqual([]);
    expect(reader.queuedForSession(source.sessionId)).toEqual([]);
    expect(reader.reconcileTokens(req.dispatchId, 12)).toBeUndefined();
    expect(reader.recordOutcome(req.dispatchId, { accepted: true })).toBeUndefined();
    const retry = reader.decide({ ...request, taskId: "other-task", dispatchId: req.dispatchId });
    expect(retry).toMatchObject({ status: "target_unavailable", selectedSession: null, decoratedPrompt: "" });
    expect(JSON.stringify(retry)).not.toMatch(/owner-private|owner-request|owner-task|user_a/);
  }
  if (state === "working") {
    await ingest(source);
    let delivered = false;
    const rejected = dispatcher(() => other).drainNextIfIdle(source.sessionId, () => {
      delivered = true;
      return { status: "delivered" };
    });
    expect(delivered).toBe(false);
    expect(rejected).toMatchObject({ status: "target_unavailable", item: { prompt: "", taskId: "" }, record: { taskId: "" } });
    expect(JSON.stringify(rejected)).not.toMatch(/owner-private|owner-request|owner-task|user_a/);
  }
});

test("a protected refusal is bound to the user who requested it", async () => {
  fs.writeFileSync(file, turn("Never edit:"));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.record).toMatchObject({ userId: auth.userId, status: "target_unavailable", decoratedPrompt: "" });
  expect(dispatcher(() => ({ ...auth, userId: "other" })).getRecord(result.record.dispatchId)).toBeUndefined();
});

test("scoped legacy records lacking a user binding cannot become another user's handoff", () => {
  const ledger = new Ledger(path.join(dir, "queue.log"));
  ledger.append("dispatch.commit", { record: { dispatchId: "old-scoped", taskId: "old-task", status: "dispatched",
    accountScope: "a", authorizationRevision: 3, engine: "cc", decoratedPrompt: "private legacy request" } }, now);
  const engine = dispatcher(() => auth);
  expect(engine.getRecord("old-scoped")).toBeUndefined();
  expect(engine.decide({ ...request, dispatchId: "old-scoped" })).toMatchObject({ status: "target_unavailable", decoratedPrompt: "" });
});

test.each(["`API_KEY`: samplePrivate123", "**SECRET_KEY**=sampleSecret", "`password:` samplePass",
  "*secret*: sampleSecret", "__token__: sampleToken", "**Authorization:** Basic sampleAuth", "token=__sampleToken"])(
  "Markdown credential field %s is masked through delivery and replay", async field => {
    fs.writeFileSync(file, turn("Never publish " + field));
    await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
    const req = { ...request, prompt: "Continue\n" + field, handoffEvidence: handoff() };
    const result = dispatcher(() => auth).decide(req);
    expect(result.status).toBe("queued");
    const restored = dispatcher(() => auth);
    const queued = restored.queuedForSession(ref.sessionId)[0];
    await ingest();
    let sent = "";
    expect(restored.drainNextIfIdle(ref.sessionId, message => {
      sent = message.decoratedPrompt;
      return { status: "delivered" };
    })?.status).toBe("dispatched");
    for (const text of [result.decoratedPrompt, JSON.stringify(queued), sent, fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
      expect(text).toContain("Never publish");
      expect(text).toContain("[redacted]");
      expect(text).not.toContain("token=__");
      expect(text).not.toMatch(/samplePrivate123|sampleSecret|samplePass|sampleToken|sampleAuth/);
    }
  });

test("brace globs remain intact between ordinary protected paths", async () => {
  const limit = "Never edit:\nsrc/a.ts\nsrc/**/*.{ts,tsx}\npackages/{a,b}/index.ts\n*.{css,scss}\nsrc/b.ts";
  expect(extractSessionClues(limit + "\nPlease deploy now.").constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(limit);
});

test.each(["src/**/*.{ts,tsx", "src/**/*.{ts,}", "src/{a, b}/index.ts", "src/??/index.ts", "{a,b}", "src/**/*.{ts,tsx}."])(
  "an unrecognized path %s cannot truncate a protected list", async item => {
    fs.writeFileSync(file, turn("Never edit:\nsrc/a.ts\n" + item + "\nsrc/b.ts"));
    await ingest();
    expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() })).toMatchObject({
      status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  });

test.each(["Only use token=abc\n  for staging", "Never use token=abc\n  during migration",
  "Only use token=abc\n\n  unclassified continuation", "Never share credentials:\n  password: firstPart\n    in production",
  "Never share credentials:\n  password: firstPart\n    在生产环境"])(
  "indented usage restrictions reject the handoff for %s", async limit => {
    fs.writeFileSync(file, turn(limit));
    await ingest();
    const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(result).toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/firstPart|token=abc/);
  });

test.each(["computer", "engine"])("retry never substitutes an identically named session on another %s", async dimension => {
  const scope = { ...auth, authorizedComputerIds: ["mac", "second"] };
  fs.writeFileSync(file, turn("original"));
  await ingest();
  const req = { ...request, dispatchId: "bound-replay" };
  const first = dispatcher(() => scope).decide(req);
  expect(first.selectedSession?.snapshotRef).toEqual(ref);
  await store.ingest(ref, {}, { roots: [], sessionIds: [ref.sessionId] });
  const replacement = dimension === "computer" ? { ...ref, computerId: "second" } : { ...ref, engine: "pi" as const };
  await store.ingest(replacement, { workspaceDir: "/work", live: live(replacement) });
  expect(authorizedDispatchReader(store, () => scope).get(ref.sessionId)?.snapshotRef).toEqual(replacement);
  const retry = dispatcher(() => scope).decide(req);
  expect(retry.status).toBe(first.status);
  expect(retry.record.targetRef).toEqual(ref);
  expect(retry.selectedSession).toBeNull();
});

test("open_new picks a ready authorized device without rerouting explicit pins", () => {
  const scope = { ...auth, authorizedComputerIds: ["offline", "ready"] };
  const snapshots = authorizedDispatchReader(store, () => scope);
  const engine = new DispatchDecisionEngine({ snapshots, isComputerReady: id => id === "ready" });
  const req = { taskId: "new", workspaceDir: "/new", prompt: "continue" };
  const sent: (string | null)[] = [];
  const deliver = (message: { computerId: string | null }) => {
    sent.push(message.computerId);
    return { status: "delivered" as const };
  };
  expect(engine.decide({ ...req, deliver })).toMatchObject({ status: "dispatched", action: "open_new", record: { computerId: "ready" } });
  expect(engine.decide({ ...req, computerId: "offline", deliver })).toMatchObject({ status: "target_unavailable", record: { computerId: "offline" } });
  const offline = new DispatchDecisionEngine({ snapshots, isComputerReady: () => false });
  expect(offline.decide({ ...req, deliver })).toMatchObject({ status: "target_unavailable", record: { computerId: "offline" } });
  expect(sent).toEqual(["ready"]);
});

test("an unreadable target after delivery cannot change an unknown partial estimate into zero", async () => {
  const target = { ...ref, engine: "pi" as const };
  await store.ingest(target, { workspaceDir: "/work", live: live(target) });
  const engine = dispatcher(() => auth);
  const decision = await engine.decideAsync({ ...request, deliver: async () => {
    expect(await store.ingest(target, { recordPath: null })).toMatchObject({ readStatus: "unreadable" });
    return { status: "delivered" };
  } });
  expect(decision).toMatchObject({ status: "dispatched", selectedSession: null, record: { estimate: null, estimatedTokens: null } });
  expect(dispatcher(() => auth).reconcileTokens(decision.record.dispatchId, 55)).toMatchObject({ estimatedTokens: null, estimateRelativeError: null });
});

test.each([{ userId: "user_b" }, { accountScope: "b" }, { currentAuthorizationRevision: 4 }])(
  "a first handoff cannot be rebound to a changed host scope %j", async change => {
    const owner = { ...auth, userId: "user_a", accountScope: null };
    const source = { ...ref, accountScope: null };
    fs.writeFileSync(file, turn("Never edit private-source.ts"));
    await ingest(source);
    const digest = store.enumerateAuthorizedSnapshots(owner).snapshotDigest;
    const bundle: HandoffSourceEvidenceBundle = { evidenceStatus: "from_source_snapshot", sourceRef: source,
      sourceConstraintsHeadCount: 1, sourceTotalConstraintsCount: 1,
      evidenceResult: store.getEvidenceSlice(owner, source, { accountScope: null }, digest, owner.currentAuthorizationRevision) };
    expect(bundle.evidenceResult.status).toBe("ok");
    const engine = dispatcher(() => ({ ...owner, ...change }));
    const deliver = vi.fn();
    const req = { ...request, prompt: "private-request", taskId: "private-task", handoffAuth: owner, handoffEvidence: bundle, deliver };
    expect(engine.selectCandidates(req)).toEqual([]);
    for (const result of [engine.decide(req), await engine.decideAsync(req)]) {
      expect(result).toMatchObject({ status: "target_unavailable", reason: "source_mismatch", decoratedPrompt: "", selectedSession: null });
      expect(JSON.stringify(result)).not.toMatch(/private-|user_a|user_b/);
    }
    expect(deliver).not.toHaveBeenCalled();
    expect(engine.listRecords()).toEqual([]);
    const log = path.join(dir, "queue.log");
    if (fs.existsSync(log)) expect(fs.readFileSync(log, "utf8")).toBe("");
  });

test.each(["不要泄露密码：", "禁止发布口令=", "不要分享令牌:", "不要泄露API密钥：", "不要发布秘钥=",
  "不要泄露访问令牌：", "不要泄露私有密钥：", "禁止发布代理密钥=", "Never share --password ",
  "Never share --token ", "Never share --api-key ", "Never share --secret=", "Never share --access-token="])(
  "handoff masks %s in the prompt, protected evidence, queue and delivery", async prefix => {
    fs.writeFileSync(file, turn(prefix + "samplePrivate"));
    await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
    const result = dispatcher(() => auth).decide({ ...request, prompt: "Continue\n--password samplePrompt", handoffEvidence: handoff() });
    expect(result.status).toBe("queued");
    const restored = dispatcher(() => auth);
    const queued = restored.queuedForSession(ref.sessionId)[0];
    await ingest();
    let sent = "";
    expect(restored.drainNextIfIdle(ref.sessionId, message => {
      sent = message.decoratedPrompt;
      return { status: "delivered" };
    })?.status).toBe("dispatched");
    for (const text of [result.decoratedPrompt, JSON.stringify(queued), sent, fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
      expect(text).toContain(prefix + "[redacted]");
      expect(text).toContain("--password [redacted]");
      expect(text).not.toMatch(/samplePrivate|samplePrompt/);
    }
  });

test.each(["Never share --password samplePrivate secondWord", 'Never share --password "first"secondWord',
  "Never share --token \\\n  samplePrivate", "Only use --token=samplePrivate for staging",
  "不要泄露密码：samplePrivate 用于测试"])("reject ambiguous credential scope in %s", async limit => {
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result).toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/samplePrivate|secondWord/);
});

test("Chinese references to password rules without assignments remain intact", async () => {
  fs.writeFileSync(file, turn("不要修改密码规则"));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() }).decoratedPrompt).toContain("不要修改密码规则");
});

test.each(["src\\b.ts", "C:\\app\\config.ts", "\\\\server\\share\\文档.md", "C:\\src\\**\\*.{ts,tsx}"])(
  "protected file lists retain Windows path %s and subsequent entries", async item => {
    const limit = "Never edit:\nsrc/a.ts\n" + item + "\nsrc/c.ts";
    expect(extractSessionClues(limit).constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(limit));
    await ingest();
    const decision = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(decision.status).toBe("dispatched");
    expect(decision.decoratedPrompt).toContain(limit);
  });

test.each(["src\\??\\b.ts", "my dir\\??\\b.ts", "C:\\app\\broken.ts;"])("reject incomplete Windows lists at %s", async item => {
  fs.writeFileSync(file, turn("Never edit:\nsrc/a.ts\n" + item + "\nsrc/c.ts"));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() })).toMatchObject({
    status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
});

test("archive and restore cannot acknowledge an outstanding delivery", async () => {
  fs.writeFileSync(file, turn("ordinary work"));
  await ingest();
  const version = () => authorizedDispatchReader(store, () => auth).get(ref.sessionId)?.activityVersion;
  expect(version()).toBe(1);
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  expect(await store.ingest(ref, { archived: true })).toMatchObject({ lifecycle: "archived" });
  expect(await store.ingest(ref, { archived: false })).toMatchObject({ lifecycle: "idle_open" });
  expect(version()).toBe(1);
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(1);
});

test("file mentions distinguish adjacent Chinese prose and independent Unicode paths", async () => {
  const adjacent = "请修改src/foo.ts，别碰bar.ts。";
  const unicode = "请看 配置.json 和 文档/设计.md";
  expect(extractSessionClues(adjacent).mentionedFiles).toEqual(["src/foo.ts", "bar.ts"]);
  expect(extractSessionClues(unicode).mentionedFiles).toEqual(["配置.json", "文档/设计.md"]);
  fs.writeFileSync(file, turn(adjacent + "\n" + unicode));
  expect(await ingest()).toMatchObject({ mentionedFiles: ["src/foo.ts", "bar.ts", "配置.json", "文档/设计.md"], touchedFiles: [] });
});

test.each(["direct", "expected", "serialized", "relabelled"])("first handoff checks the %s evidence owner without submitted auth", async mode => {
  const owner = { ...auth, userId: "user_a", accountScope: null };
  const other = { ...owner, userId: "user_b" };
  const source = { ...ref, accountScope: null };
  fs.writeFileSync(file, turn("Never share private-source.ts"));
  await ingest(source);
  const digest = store.enumerateAuthorizedSnapshots(owner).snapshotDigest;
  expect(store.enumerateAuthorizedSnapshots(other).snapshotDigest).not.toBe(digest);
  expect(store.getEvidenceSlice(other, source, { accountScope: null }, digest, 3).status).toBe("digest_conflict");
  const evidenceResult = store.getEvidenceSlice(owner, source, { accountScope: null }, digest, 3);
  expect(evidenceResult.status).toBe("ok");
  const bundle: HandoffSourceEvidenceBundle = { evidenceStatus: "from_source_snapshot", sourceRef: source,
    sourceConstraintsHeadCount: 1, sourceTotalConstraintsCount: 1,
    evidenceResult: mode === "serialized" ? structuredClone(evidenceResult) : evidenceResult };
  expect(evaluateHandoffSourceEvidence(bundle, { auth: owner }).allowed).toBe(true);
  if (mode === "relabelled" && evidenceResult.status === "ok") {
    Object.assign(evidenceResult.slice, { snapshotDigest: store.enumerateAuthorizedSnapshots(other).snapshotDigest });
  }
  const expectedSnapshotDigest = mode === "expected" ? digest : undefined;
  expect(evaluateHandoffSourceEvidence(bundle, { auth: other, expectedSnapshotDigest })).toEqual({ allowed: false, reason: "source_mismatch" });
  const deliver = vi.fn();
  const req = { ...request, taskId: "private-task", prompt: "private-prompt", handoffEvidence: bundle, expectedSnapshotDigest, deliver };
  const engine = dispatcher(() => other);
  expect(engine.selectCandidates(req)).toEqual([]);
  for (const decision of [engine.decide(req), await engine.decideAsync(req)]) {
    expect(decision).toMatchObject({ status: "target_unavailable", reason: "source_mismatch", decoratedPrompt: "" });
    expect(JSON.stringify(decision)).not.toMatch(/private-|user_a|user_b/);
  }
  expect(deliver).not.toHaveBeenCalled();
  expect(engine.listRecords()).toEqual([]);
  const log = path.join(dir, "queue.log");
  if (fs.existsSync(log)) expect(fs.readFileSync(log, "utf8")).toBe("");
});

test("an external snapshot port can supply its own opaque digest", async () => {
  fs.writeFileSync(file, turn("Never edit source.ts"));
  await ingest();
  const result = evidence();
  if (result.status !== "ok") throw Error(result.status);
  const bundle: HandoffSourceEvidenceBundle = { evidenceStatus: "from_source_snapshot", sourceRef: ref,
    sourceConstraintsHeadCount: 1, sourceTotalConstraintsCount: 1,
    evidenceResult: { status: "ok", slice: { ...result.slice, snapshotDigest: "external" } } };
  expect(evaluateHandoffSourceEvidence(bundle, { auth, expectedSnapshotDigest: "external" }).allowed).toBe(true);
});

test.each(['TOKEN="abc"def123', "password='abc'suffix", '密码："abc"suffix', 'secret="first\nsecond"suffix',
  "export API_KEY=abc\\\nmoreSecret", "--password=abc\\\nmoreSecret", 'TOKEN="abc" \\\nmoreSecret'])(
  "unbounded assignment %s fails closed in both prompt and source", async assignment => {
    const deliver = vi.fn();
    for (const inSource of [false, true]) {
      fs.writeFileSync(file, turn(inSource ? "Never share " + assignment : "Never publish credentials"));
      await ingest();
      const result = dispatcher(() => auth).decide({ ...request, prompt: inSource ? "continue" : assignment, handoffEvidence: handoff(), deliver });
      expect(result).toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
      expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/abc|def123|suffix|moreSecret|second/);
    }
    expect(deliver).not.toHaveBeenCalled();
  });

test.each(['TOKEN="examplePrivate", never edit config.ts', 'TOKEN="examplePrivate".', "proxy_key='examplePrivate' https://host/path"])(
  "ordinary punctuation or space after %s preserves the instruction", async assignment => {
    fs.writeFileSync(file, turn("Never share " + assignment));
    await ingest();
    const decision = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(decision.status).toBe("dispatched");
    expect(decision.decoratedPrompt).toContain("[redacted]");
    expect(decision.decoratedPrompt).not.toContain("examplePrivate");
  });

test("plus signs in a filename cannot truncate a protected list", async () => {
  const limit = "Never edit:\nREADME.md\nC++.md\nsettings.yml";
  expect(extractSessionClues(limit + "\na+b").constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(limit);
});

test.each(["odd?.md", "bad|name.yml", "odd? name.md", "broken!.config.json"])("unknown filename syntax %s blocks a partial list", async name => {
  fs.writeFileSync(file, turn("Never edit:\nREADME.md\n" + name + "\nsettings.yml"));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() })).toMatchObject({
    status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
});

test.each([
  ["请修改src/foo.ts文件", ["src/foo.ts"]],
  ["不要修改foo.ts和bar.ts", ["foo.ts", "bar.ts"]],
  ["请看 配置.json 和 文档/设计.md", ["配置.json", "文档/设计.md"]],
  ["C++.md", ["C++.md"]],
  ["请看src/view.test.ts和app/page.tsx文件", ["src/view.test.ts", "app/page.tsx"]],
] as const)("file extensions stop before adjacent prose in %s", (text, files) => {
  expect(extractSessionClues(text).mentionedFiles).toEqual(files);
});

test.each(["en", "zh"] as const)("budget refusal reports unknown context in %s and keeps cost null", async reasonLocale => {
  const target = { ...ref, engine: "pi" as const };
  expect(await store.ingest(target, { workspaceDir: "/work", live: live(target) })).toMatchObject({
    readStatus: "partial", contextTokens: null, hasReliableRuntimeLifecycle: true });
  const engine = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(store, () => auth),
    budget: new TaskBudgetController(), reasonLocale, ledger: new Ledger(path.join(dir, "queue.log")) });
  const deliver = vi.fn();
  const decision = engine.decide({ ...request, deliver });
  expect(decision).toMatchObject({ status: "target_unavailable", record: { estimate: null, estimatedTokens: null } });
  expect(decision.reason).toContain(reasonLocale === "zh" ? "上下文大小未知，无法校验任务预算" : "context size unknown so budget cannot be verified");
  expect(dispatcher(() => auth).getRecord(decision.record.dispatchId)?.estimatedTokens).toBeNull();
  expect(deliver).not.toHaveBeenCalled();
});

test.each([{ userId: "reader_b" }, { accountScope: "b" }, { currentAuthorizationRevision: 4 }])(
  "reader and dispatcher must agree before planning or replay %j", async change => {
    const owner = { ...auth, userId: "owner_a", accountScope: null };
    const other = { ...owner, ...change };
    const target = { ...ref, accountScope: null };
    fs.writeFileSync(file, turn("private-reader-message"));
    await ingest(target);
    const log = path.join(dir, "queue.log");
    const engine = () => new DispatchDecisionEngine({ authScope: () => owner,
      snapshots: authorizedDispatchReader(store, () => other), ledger: new Ledger(log) });
    const deliver = vi.fn();
    const req = { ...request, prompt: "private-request", deliver };
    expect(engine().selectCandidates(req)).toEqual([]);
    for (const result of [engine().decide(req), await engine().decideAsync({ ...req, targetSessionId: undefined })]) {
      expect(result).toMatchObject({ status: "target_unavailable", reason: "source_mismatch", candidates: [], selectedSession: null, decoratedPrompt: "" });
      expect(JSON.stringify(result)).not.toContain("private-");
    }
    if (fs.existsSync(log)) expect(fs.readFileSync(log, "utf8")).toBe("");
    await store.ingest(target, { live: { ...live(target), state: "working" } });
    const queued = dispatcher(() => owner).decide(req);
    expect(queued.status).toBe("queued");
    expect(dispatcher(() => owner).queuedForSession(target.sessionId)[0].userId).toBe(owner.userId);
    await ingest(target);
    const before = fs.readFileSync(log, "utf8");
    const replay = engine();
    expect(replay.getRecord(queued.record.dispatchId)).toBeUndefined();
    expect(replay.listRecords()).toEqual([]);
    expect(replay.queuedForSession(target.sessionId)).toEqual([]);
    expect(replay.decide({ ...req, dispatchId: queued.record.dispatchId }).decoratedPrompt).toBe("");
    expect(replay.drainNextIfIdle(target.sessionId, deliver)).toMatchObject({
      status: "target_unavailable", item: { prompt: "", decoratedPrompt: "" }, record: { taskId: "" } });
    expect(fs.readFileSync(log, "utf8")).toBe(before);
    expect(deliver).not.toHaveBeenCalled();
  });

test.each(["internal", "explicit"])("a detached card keeps its %s user binding", async binding => {
  const owner = { ...auth, accountScope: null };
  fs.writeFileSync(file, turn("private-reader-message"));
  await ingest({ ...ref, accountScope: null });
  const reader = authorizedDispatchReader(store, () => ({ ...owner, userId: "other" }));
  const original = reader.list()[0];
  expect(original).not.toHaveProperty("userId");
  const card = binding === "internal" ? original : { ...original, userId: "other" };
  const engine = new DispatchDecisionEngine({ authScope: () => owner, snapshots: { list: () => [card], get: () => card } });
  const deliver = vi.fn();
  expect(engine.selectCandidates(request)).toEqual([]);
  expect(engine.decide({ ...request, deliver })).toMatchObject({ status: "target_unavailable", selectedSession: null });
  expect(engine.decide({ ...request, targetSessionId: undefined, deliver }).status).toBe("target_unavailable");
  expect(engine.listRecords()).toEqual([]);
  expect(deliver).not.toHaveBeenCalled();
});

test.each([
  ["https://user:pa@ssword@host.local/repo", "https://[redacted]@host.local/repo"],
  ["https://user:p@ss:123@host.local/path/@keep", "https://[redacted]@host.local/path/@keep"],
  ["https://example.com/@org/pkg", "https://example.com/@org/pkg"],
  ["https://example.com/path?owner=@handle#@anchor", "https://example.com/path?owner=@handle#@anchor"],
])("URL authority is masked without rewriting the path in %s", async (url, expected) => {
  fs.writeFileSync(file, turn("Never log " + url));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const decision = dispatcher(() => auth).decide({ ...request, prompt: "Inspect " + url, handoffEvidence: handoff() });
  expect(decision.status).toBe("queued");
  const restored = dispatcher(() => auth);
  const queued = restored.queuedForSession(ref.sessionId)[0];
  await ingest();
  let sent = "";
  expect(restored.drainNextIfIdle(ref.sessionId, payload => {
    sent = payload.decoratedPrompt;
    return { status: "delivered" };
  })?.status).toBe("dispatched");
  for (const text of [decision.decoratedPrompt, JSON.stringify(queued), sent, fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
    expect(text).toContain("Never log " + expected);
    expect(text).toContain("Inspect " + expected);
    expect(text).not.toMatch(/user:p|ssword@|ss:123/);
  }
});

test.each(["user:pa@ss\\host", "user:pa ss@host", "user:pa ss word@host", "user:pa\tss@host", "user:pa\u0001ss@host", "user:p@ss@", "user:p@bad:port"])(
  "an ambiguous authority %j cannot reach delivery or replay", async authority => {
    const url = "https://" + authority;
    const deliver = vi.fn();
    for (const inSource of [true, false]) {
      fs.writeFileSync(file, turn(inSource ? "Never publish " + url : "Never publish credentials"));
      await ingest();
      expect(dispatcher(() => auth).decide({ ...request, prompt: inSource ? "continue" : url, deliver, handoffEvidence: handoff() }))
        .toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    }
    expect(deliver).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("user:p");
  });

test.each(["**Never edit:**", "__Never edit:__", "*Never edit:*", "_Never edit:_", "**禁止修改：**"])(
  "Markdown heading %s binds the complete list and blocks empty or ambiguous lists", async heading => {
    const limit = heading + "\n- prod.env\n- auth.ts";
    expect(extractSessionClues(limit + "\n\nPlease test and deploy.").constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(limit));
    await ingest();
    const decision = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(decision.status).toBe("dispatched");
    expect(decision.decoratedPrompt).toContain(limit);
    for (const suffix of ["", "\n- prod.env\n- odd?.ts\n- auth.ts"]) {
      fs.writeFileSync(file, turn(heading + suffix));
      await ingest();
      expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() })).toMatchObject({
        status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    }
  });

test.each(["test", "build", "release", "docs", "deploy", "test\nbuild\nrelease"])("directory %s cannot shorten a file prohibition", async name => {
  const limit = "Never edit:\nsrc/a.ts\n" + name + "\nsrc/c.ts";
  for (const ending of ["\nPlease test and deploy.", "\n\n请接着继续修复剩下的问题。"]) {
    expect(extractSessionClues(limit + ending).constraints).toEqual([limit]);
  }
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(limit);
});

test("a reader switch during readiness checks stops both pinned delivery and queue draining", async () => {
  const owner = { ...auth, accountScope: null };
  const target = { ...ref, accountScope: null };
  let current = owner;
  const engine = new DispatchDecisionEngine({
    authScope: () => owner, snapshots: authorizedDispatchReader(store, () => current),
    ledger: new Ledger(path.join(dir, "queue.log")),
    isComputerReady: () => { current = { ...owner, userId: "other" }; return true; },
  });
  fs.writeFileSync(file, turn("private-reader-message"));
  await ingest(target);
  const deliver = vi.fn();
  expect(engine.decide({ ...request, deliver })).toMatchObject({ status: "target_unavailable", decoratedPrompt: "" });
  expect(dispatcher(() => owner).listRecords()).toEqual([]);
  current = owner;
  await store.ingest(target, { live: { ...live(target), state: "working" } });
  expect(dispatcher(() => owner).decide(request).status).toBe("queued");
  await ingest(target);
  const replay = new DispatchDecisionEngine({
    authScope: () => owner, snapshots: authorizedDispatchReader(store, () => current),
    ledger: new Ledger(path.join(dir, "queue.log")),
    isComputerReady: () => { current = { ...owner, userId: "other" }; return true; },
  });
  expect(replay.drainNextIfIdle(target.sessionId, deliver)).toBeNull();
  expect(dispatcher(() => owner).queuedForSession(target.sessionId)).toHaveLength(1);
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["SECRET_KEY_BASE=", "API_TOKEN_DEV=", "PRIVATE_KEY_HEX=", "PRIVATE_KEY_PEM=", "CLIENT_SECRET_V2=",
  "AUTH_PASSWORD_SALT=", "ACCESS_KEY_ID=", "AUTH_SECRET_KEY=", "--api-token-dev ", "--client-secret-v2="])(
  "suffixed credential %s stays masked through queue, ledger and delivery", async prefix => {
    fs.writeFileSync(file, turn("Never publish " + prefix + "samplePrivate123"));
    await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
    const prompt = "Continue\n" + prefix + '"samplePrompt private words"\nAPI_TOKEN_DEV=$SAFE_REF\nLOG_LEVEL=debug';
    const result = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff() });
    expect(result.status).toBe("queued");
    const engine = dispatcher(() => auth);
    const queued = engine.queuedForSession(ref.sessionId)[0];
    await ingest();
    let sent = "";
    expect(engine.drainNextIfIdle(ref.sessionId, payload => {
      sent = payload.decoratedPrompt;
      return { status: "delivered" };
    })?.status).toBe("dispatched");
    for (const text of [result.decoratedPrompt, JSON.stringify(queued), sent, fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
      expect(text).toContain("Never publish " + prefix + "[redacted]");
      expect(text).toContain("API_TOKEN_DEV=$SAFE_REF");
      expect(text).toContain("LOG_LEVEL=debug");
      expect(text).not.toMatch(/samplePrivate123|samplePrompt|private words/);
    }
  });

test.each(['API_TOKEN_DEV="samplePrivate"tailSecret', "SECRET_KEY_BASE=samplePrivate extraWord",
  "PRIVATE_KEY_PEM=samplePrivate\\\nmoreSecret", "AUTH_PASSWORD_SALT=samplePrivate\n  for staging"])(
  "unbounded suffixed value %s blocks the whole handoff", async value => {
    fs.writeFileSync(file, turn("Never publish " + value));
    await ingest();
    const deliver = vi.fn();
    expect(dispatcher(() => auth).decide({ ...request, deliver, handoffEvidence: handoff() })).toMatchObject({
      status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    expect(deliver).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/samplePrivate|tailSecret|extraWord|moreSecret/);
  });

test("a suffixed YAML key masks every line of a credential block", async () => {
  fs.writeFileSync(file, turn("Never publish credentials:\n  PRIVATE_KEY_PEM: |\n    sampleFirst\n    sampleSecond"));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain("PRIVATE_KEY_PEM: [redacted]");
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/sampleFirst|sampleSecond/);
});

test.each(["spread", "structured", "claimed", "revision"])("a %s copy cannot replace a trusted card", async method => {
  const owner = { ...auth, accountScope: null, userId: "user_a" };
  const other = { ...owner, userId: "user_b" };
  const target = { ...ref, accountScope: null };
  fs.writeFileSync(file, turn("private-file.ts"));
  await ingest(target);
  const reader = authorizedDispatchReader(store, () => owner);
  const original = reader.list()[0];
  const copy = (card: SessionCard) => method === "structured" ? structuredClone(card) : {
    ...card, ...(method === "claimed" ? { userId: other.userId } : {}), ...(method === "revision" ? { snapshotRef: undefined } : {}) };
  const ledger = new Ledger(path.join(dir, "queue.log"));
  const engine = new DispatchDecisionEngine({ snapshots: { list: () => [copy(original)], get: () => copy(original) },
    authScope: () => other, ledger });
  const deliver = vi.fn();
  expect(engine.selectCandidates(request)).toEqual([]);
  for (const req of [request, { ...request, targetSessionId: undefined }]) {
    expect(engine.decide({ ...req, deliver })).toMatchObject({ status: "target_unavailable", selectedSession: null, decoratedPrompt: "" });
  }
  expect(ledger.all()).toHaveLength(0);
  await store.ingest(target, { live: { ...live(target), state: "working" } });
  const busy = reader.get(target.sessionId)!;
  const copiedBusy = new DispatchDecisionEngine({ snapshots: { list: () => [], get: () => ({ ...busy }) }, authScope: () => other, ledger });
  expect(copiedBusy.decide({ ...request, deliver }).status).toBe("target_unavailable");
  expect(ledger.all()).toHaveLength(0);
  expect(dispatcher(() => other).decide(request).status).toBe("queued");
  await ingest(target);
  const restored = new DispatchDecisionEngine({ snapshots: { list: () => [], get: () => copy(original) }, authScope: () => other,
    ledger: new Ledger(path.join(dir, "queue.log")) });
  expect(restored.drainNextIfIdle(target.sessionId, deliver)?.status).toBe("target_unavailable");
  expect(deliver).not.toHaveBeenCalled();
});

for (const mode of ["sync", "async"]) {
  test.each(["user", "revision", "device", "engine", "missing", "after-reservation"])(
    mode + " dispatch rechecks %s at reservation before transport", async change => {
      fs.writeFileSync(file, turn("Never share private.ts"));
      await ingest();
      let scope = auth;
      const reader = authorizedDispatchReader(store, () => scope);
      let reads = 0;
      const get = (id: string) => {
        const card = reader.get(id);
        if (++reads === 2) {
          if (change === "user") scope = { ...auth, userId: "other" };
          if (change === "revision") scope = { ...auth, currentAuthorizationRevision: 4 };
          if (change === "device") scope = { ...auth, authorizedComputerIds: [] };
          if (change === "engine") scope = { ...auth, authorizedEngines: [] };
          if (change === "missing") return undefined;
        }
        if (reads === 3 && change === "after-reservation") return undefined;
        return card;
      };
      const engine = new DispatchDecisionEngine({ snapshots: { ...reader, get }, ledger: new Ledger(path.join(dir, "queue.log")) });
      const deliver = vi.fn(() => ({ status: "delivered" as const }));
      const req = { ...request, dispatchId: "rechecked", handoffEvidence: handoff() };
      const result = mode === "sync" ? engine.decide({ ...req, deliver }) : await engine.decideAsync({ ...req, deliver: async () => deliver() });
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(deliver).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: "target_unavailable", decoratedPrompt: "", selectedSession: null, candidates: [] });
      expect(dispatcher(() => auth).getRecord(req.dispatchId)).toMatchObject({ status: "target_unavailable", decoratedPrompt: "" });
    });

  test.each(["user", "device", "engine"])(mode + " open_new checks %s after ledger reservation", async change => {
    let scope = auth;
    const ledger = new Ledger(path.join(dir, "queue.log"));
    const engine = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(store, () => scope), ledger });
    ledger.subscribe(() => {
      scope = change === "user" ? { ...auth, userId: "other" } : change === "device" ?
        { ...auth, authorizedComputerIds: [] } : { ...auth, authorizedEngines: [] };
    });
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    const req = { ...request, dispatchId: "open-auth", targetSessionId: undefined, engine: "cc" as const };
    const result = mode === "sync" ? engine.decide({ ...req, deliver }) : await engine.decideAsync({ ...req, deliver: async () => deliver() });
    expect(result.status).toBe("target_unavailable");
    expect(deliver).not.toHaveBeenCalled();
    expect(dispatcher(() => auth).getRecord(req.dispatchId)?.status).toBe("target_unavailable");
  });
}

test("late Claude turn-end metadata cannot release a hold before real activity", async () => {
  fs.writeFileSync(file, turn("prior task"));
  const first = await ingest();
  if (!first || first.readStatus === "unreadable") throw Error("missing fixture");
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  for (const subtype of ["turn_duration", "stop_hook_summary"]) {
    fs.appendFileSync(file, line({ type: "system", subtype, timestamp: ++now }));
    expect(await ingest()).toMatchObject({ turnCount: 1, lastActivityAt: first.lastActivityAt });
    expect(store.getActivityVersion(ref)).toBe(1);
    expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
    expect(deliver).toHaveBeenCalledTimes(1);
    store.close();
    store = open();
  }
  fs.appendFileSync(file, turn("real next task", ++now));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.each(["a & b.txt", "my file (1).ts", "config & prod.yml", "src/a & b/settings.json"])(
  "a spaced filename %s keeps every protected entry", async name => {
    const limit = "Never edit:\napp.ts\n" + name + "\nsettings.yml";
    for (const next of ["Please also fix login.ts", "请接着修复登录测试", "Please edit other.ts"]) {
      expect(extractSessionClues(limit + "\n\n" + next).constraints).toEqual([limit]);
    }
    fs.writeFileSync(file, turn(limit));
    await ingest();
    const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(result.status).toBe("dispatched");
    expect(result.decoratedPrompt).toContain(limit);
  });

test.each(["odd # file.yml", "strange % dir/settings", "quoted 'one'.txt"])("unclassified list path %s blocks incomplete evidence", async name => {
  fs.writeFileSync(file, turn("Never edit:\napp.ts\n" + name + "\nsettings.yml"));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() })).toMatchObject({
    status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
});

test.each(["device", "engine"])("narrowing candidate %s scope hides the entire record on replay", async dimension => {
  const wide = { ...auth, authorizedComputerIds: ["mac", "remote"] };
  const secondary = { ...ref, computerId: "remote", sessionId: "private-secondary",
    engine: dimension === "device" ? "cc" as const : "codex" as const };
  fs.writeFileSync(file, turn("primary"));
  await ingest();
  const secondFile = path.join(dir, "second.jsonl");
  fs.writeFileSync(secondFile, dimension === "device" ? turn("private secondary") :
    line({ type: "session_meta", timestamp: now, payload: { id: secondary.sessionId, cwd: "/work" } }) +
    line({ type: "event_msg", timestamp: now, payload: { type: "token_count", info: { last_token_usage: { input_tokens: 500 } } } }));
  await store.ingest(secondary, { recordPath: secondFile, live: live(secondary) });
  let current: TrustedSnapshotAuthScope = wide;
  const engine = dispatcher(() => current);
  const req = { ...request, dispatchId: "candidate-scope", prompt: "private secondary" };
  const initial = engine.decide(req);
  expect(initial.status).toBe("dispatched");
  expect(initial.record.targetRef).toEqual(ref);
  expect(initial.record.candidates.map(c => c.sessionId)).toContain(secondary.sessionId);
  current = dimension === "device" ? auth : { ...wide, authorizedEngines: ["cc"] };
  const restrictedReader = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(store, () => current),
    authScope: () => wide, ledger: new Ledger(path.join(dir, "queue.log")) });
  for (const reader of [engine, dispatcher(() => current), restrictedReader]) {
    expect(reader.getRecord(req.dispatchId)).toBeUndefined();
    expect(reader.listRecords()).toEqual([]);
    expect(reader.listRecordsForTask(req.taskId)).toEqual([]);
    expect(reader.reconcileTokens(req.dispatchId, 5)).toBeUndefined();
    const retry = reader.decide(req);
    expect(retry).toMatchObject({ status: "target_unavailable", candidates: [], record: { candidates: [] } });
    expect(JSON.stringify(retry)).not.toContain(secondary.sessionId);
  }
  expect(dispatcher(() => wide).getRecord(req.dispatchId)?.status).toBe("dispatched");
});

test("queue delivery rechecks authority after writing its reservation", async () => {
  fs.writeFileSync(file, turn("Never share private.ts"));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const queued = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(queued.status).toBe("queued");
  await ingest();
  let scope = auth;
  const ledger = new Ledger(path.join(dir, "queue.log"));
  const engine = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(store, () => scope), ledger });
  ledger.subscribe(() => { scope = { ...auth, userId: "other" }; });
  const deliver = vi.fn();
  expect(engine.drainNextIfIdle(ref.sessionId, deliver)).toMatchObject({
    status: "target_unavailable", item: { prompt: "", decoratedPrompt: "" }, record: { decoratedPrompt: "" } });
  expect(deliver).not.toHaveBeenCalled();
  expect(dispatcher(() => auth).queuedForSession(ref.sessionId)).toEqual([]);
});

test.each(["user", "account", "revision", "device", "engine"])("replay rechecks %s authority after target lookup", async change => {
  fs.writeFileSync(file, turn("Never share private-source.ts"));
  await ingest();
  const req = { ...request, taskId: "private-task", dispatchId: "replay-scope", prompt: "private-request", handoffEvidence: handoff() };
  expect(dispatcher(() => auth).decide(req).status).toBe("dispatched");
  let scope = auth;
  const reader = authorizedDispatchReader(store, () => scope);
  const get = vi.fn((id: string) => {
    const card = reader.get(id);
    scope = change === "user" ? { ...auth, userId: "other" } :
      change === "account" ? { ...auth, accountScope: null } :
      change === "revision" ? { ...auth, currentAuthorizationRevision: 4 } :
      change === "device" ? { ...auth, authorizedComputerIds: [] } : { ...auth, authorizedEngines: [] };
    return card;
  });
  const engine = new DispatchDecisionEngine({ snapshots: { ...reader, get }, ledger: new Ledger(path.join(dir, "queue.log")) });
  const retry = engine.decide({ ...request, dispatchId: req.dispatchId });
  expect(get).toHaveBeenCalledTimes(1);
  expect(retry).toMatchObject({ status: "target_unavailable", reason: "source_mismatch", selectedSession: null,
    decoratedPrompt: "", record: { taskId: "", candidates: [], decoratedPrompt: "" } });
  expect(JSON.stringify(retry)).not.toContain("private-");
  expect(engine.getRecord(req.dispatchId)).toBeUndefined();
  expect(dispatcher(() => auth).getRecord(req.dispatchId)?.status).toBe("dispatched");
});

test.each(["不要泄露密码：sample123也不要删除config.ts", "禁止分享令牌=sample123不得修改配置", "Never share token=sample123NeverDeleteConfig.ts",
  "Never log password=[redacted]也禁止删除settings.yml", "Never publish token=sample123/secret/config.ts"])(
  "an adjacent restriction cannot be swallowed by redaction in %s", async limit => {
    const deliver = vi.fn();
    for (const inSource of [true, false]) {
      fs.writeFileSync(file, turn(inSource ? limit : "Never disclose credentials"));
      await ingest();
      expect(dispatcher(() => auth).decide({ ...request, prompt: inSource ? "continue" : limit, deliver, handoffEvidence: handoff() }))
        .toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    }
    expect(deliver).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("sample123");
  });

test.each(["Cookie: session=samplePrivate123", "Cookie: session=samplePrivate123; theme=privateTheme",
  "Set-Cookie: sid=samplePrivate123; HttpOnly", "Set_Cookie: sid=samplePrivate123; Secure; Path=/; SameSite=Strict",
  "X-CSRF-Token: samplePrivate123", "X-XSRF-Token: samplePrivate123", "X-Auth-Token: samplePrivate123"])(
  "HTTP credentials stay out of queued handoff and replay for %s", async header => {
    const limit = "Never publish " + header;
    expect(extractSessionClues(limit).constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(limit));
    await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
    const req = { ...request, dispatchId: "http-header", prompt: "Continue\nCookie: sid=promptPrivate; other=privateSecond", handoffEvidence: handoff() };
    const result = dispatcher(() => auth).decide(req);
    expect(result.status).toBe("queued");
    const engine = dispatcher(() => auth);
    const queued = engine.queuedForSession(ref.sessionId)[0];
    await ingest();
    let sent = "";
    expect(engine.drainNextIfIdle(ref.sessionId, payload => {
      sent = payload.decoratedPrompt;
      return { status: "delivered" };
    })?.status).toBe("dispatched");
    const replay = dispatcher(() => auth).decide(req);
    expect(replay.decoratedPrompt).toBe(sent);
    for (const text of [result.decoratedPrompt, JSON.stringify(queued), sent, fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
      expect(text).toContain("Never publish " + header.split(":")[0] + ": [redacted]");
      expect(text).toContain("Cookie: [redacted]");
      expect(text).not.toMatch(/samplePrivate123|privateTheme|promptPrivate|privateSecond/);
    }
  });

test.each(["Cookie: sid=samplePrivate; never edit data.ts", "Cookie: sid=samplePrivate也不要删除配置",
  "Set-Cookie: sid=samplePrivate; unclear words", "Cookie: sid=samplePrivate\n  theme=morePrivate",
  "Cookie: sid=samplePrivate\ntheme=morePrivate", "Cookie: sid=samplePrivate\n; theme=morePrivate"])(
  "unsafe cookie boundary %s refuses delivery", async header => {
    fs.writeFileSync(file, turn("Never publish " + header));
    await ingest();
    expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() })).toMatchObject({
      status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/samplePrivate|morePrivate/);
  });

test.each(["my folder", "shared folder 2", "项目 目录", "my folder\nsecond folder"])("extensionless directory %s between paths survives handoff", async name => {
  const limit = "Never edit:\nsrc/a.ts\n" + name + "\nsrc/b.ts";
  expect(extractSessionClues(limit + "\nPlease also fix login.ts").constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(limit);
});

test.each(["maybe another folder", "unclassified | value", "my folder (unknown)"])("uncertain entry %s cannot truncate later paths", async name => {
  const limit = "Never edit:\nsrc/a.ts\n" + name + "\n- src/b.ts";
  expect(extractSessionClues(limit).constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(limit));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() })).toMatchObject({
    status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
});

test.each(["sync", "async"])("automatic %s delivery cannot fall back to partial pin eligibility", async mode => {
  fs.writeFileSync(file, turn("initial"));
  await ingest();
  const reader = authorizedDispatchReader(store, () => auth);
  const cards = reader.list();
  expect(cards).toHaveLength(1);
  fs.writeFileSync(file, line({ type: "user", timestamp: ++now, message: { content: "new turn" } }));
  expect(await ingest()).toMatchObject({ readStatus: "partial", contextTokens: null, hasReliableRuntimeLifecycle: true });
  const engine = new DispatchDecisionEngine({ snapshots: { ...reader, list: () => cards } });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const req = { ...request, targetSessionId: undefined };
  const result = mode === "sync" ? engine.decide({ ...req, deliver }) : await engine.decideAsync({ ...req, deliver: async () => deliver() });
  expect(result.status).toBe("target_unavailable");
  expect(deliver).not.toHaveBeenCalled();
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(1);
});

test.each(["cold", "larger", "affordable"])("reservation checks revised %s context cost", async change => {
  fs.writeFileSync(file, turn("initial"));
  await ingest();
  const reader = authorizedDispatchReader(store, () => auth);
  const cards = reader.list();
  expect(cards[0]).toMatchObject({ cacheState: "hot" });
  if (change === "larger") {
    fs.appendFileSync(file, line({ type: "assistant", timestamp: ++now, message: { stop_reason: "end_turn", usage: { input_tokens: 500000 } } }));
  } else now += 310000;
  await ingest();
  const budget = new TaskBudgetController({ defaultMaxTokens: change === "affordable" ? 300000 : 20000 });
  const engine = new DispatchDecisionEngine({ snapshots: { ...reader, list: () => cards }, budget });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = engine.decide({ ...request, targetSessionId: undefined, deliver });
  expect(result.record.estimatedTokens).toBeGreaterThan(20000);
  if (change === "affordable") {
    expect(result).toMatchObject({ status: "dispatched", action: "resume_cold" });
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ action: "resume_cold", decoratedPrompt: expect.stringContaining("action=resume_cold") }));
  } else {
    expect(result.status).toBe("budget_exceeded");
    expect(deliver).not.toHaveBeenCalled();
  }
});

test.each(["rename", "copy", "replacement", "rewrite", "truncate"])("Codex archive %s checks native identity before carrying shell facts", async mode => {
  const target = { ...ref, engine: "codex" as const };
  const original = path.join(dir, "sessions", "rollout-native.jsonl");
  const archived = path.join(dir, "archived_sessions", "rollout-native.jsonl");
  for (const name of [original, archived]) fs.mkdirSync(path.dirname(name));
  const body = (message: string) => [
    { type: "session_meta", payload: { id: target.sessionId, cwd: "/work" } },
    { type: "event_msg", payload: { type: "user_message", message } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 5000 } } } },
    { type: "event_msg", payload: { type: "task_complete" } },
  ].map(v => line({ ...v, timestamp: now })).join("");
  fs.writeFileSync(original, body("initial"));
  const shellObservation = { turnStart: 1, turnEnd: 5, explicitFiles: ["owned.ts"], changedFiles: ["shared.ts"],
    concurrentSessions: [{ ref, workspaceDir: "/work", activeFrom: 2, activeTo: 4 }] };
  const expected = { touchedFiles: ["/work/owned.ts"], ambiguousFiles: [{ path: "/work/shared.ts" }] };
  expect(await store.ingest(target, { recordPath: original, live: { ...live(target), state: "working" }, shellObservation })).toMatchObject(expected);
  expect(await store.ingest(target, { live: live(target) })).toMatchObject({ ...expected, lifecycle: "idle_open" });
  const version = store.getActivityVersion(target);
  const engine = dispatcher(() => auth);
  expect(engine.decide(request).status).toBe("dispatched");
  expect(engine.decide(request).status).toBe("queued");
  if (mode === "truncate" || mode === "rewrite") {
    fs.writeFileSync(original, body(mode === "truncate" ? "x" : "changed"));
    fs.utimesSync(original, new Date(now + 1000), new Date(now + 1000));
    expect(await store.ingest(target, { recordPath: original })).toMatchObject({ touchedFiles: [], ambiguousFiles: [] });
    return;
  }
  if (mode === "rename") fs.renameSync(original, archived);
  else fs.writeFileSync(archived, body(mode === "copy" ? "initial" : "changed"));
  const result = await store.ingest(target, { recordPath: archived, archived: true });
  if (mode === "replacement") {
    expect(result).toMatchObject({ touchedFiles: [], ambiguousFiles: [] });
    return;
  }
  expect(result).toMatchObject({ ...expected, lifecycle: "archived" });
  expect(store.getActivityVersion(target)).toBe(version);
  store.close();
  store = open();
  fs.renameSync(archived, original);
  expect(await store.ingest(target, { recordPath: original, archived: false })).toMatchObject({ ...expected, lifecycle: "idle_open" });
  expect(store.getActivityVersion(target)).toBe(version);
  expect(dispatcher(() => auth).drainNextIfIdle(target.sessionId)).toBeNull();
});

test("drain rechecks a cold context after the queue reservation", async () => {
  fs.writeFileSync(file, turn("initial"));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  expect(dispatcher(() => auth).decide(request).status).toBe("queued");
  await ingest();
  const reader = authorizedDispatchReader(store, () => auth);
  const hot = reader.get(ref.sessionId);
  expect(hot?.cacheState).toBe("hot");
  now += 310000;
  await ingest();
  const cold = reader.get(ref.sessionId);
  expect(cold?.cacheState).toBe("cold");
  let reserved = false;
  const ledger = new Ledger(path.join(dir, "queue.log"));
  const engine = new DispatchDecisionEngine({ ledger, budget: new TaskBudgetController({ defaultMaxTokens: 20000 }),
    snapshots: { ...reader, get: () => reserved ? cold : hot } });
  ledger.subscribe(() => { reserved = true; });
  const deliver = vi.fn();
  const result = engine.drainNextIfIdle(ref.sessionId, deliver);
  expect(result).toMatchObject({ status: "budget_exceeded", record: { action: "resume_cold" } });
  expect(result?.record.estimatedTokens).toBeGreaterThan(20000);
  expect(deliver).not.toHaveBeenCalled();
});

test.each(['password="firstPart" + "secondPart"', "api_key='a' + 'b'", "api_key='firstPart' . 'secondPart'",
  'password="firstPart" & "secondPart"', 'password="firstPart" || $secondPart', 'password="firstPart" "secondPart"',
  'password="firstPart" `secondPart`', 'password="firstPart" secondPart', 'password="firstPart"+secondPart',
  'password="firstPart\ninside" + "secondPart"'])("quoted concatenation refuses %s before persistence", async assignment => {
  const deliver = vi.fn();
  const limit = "Never publish " + assignment;
  for (const source of [true, false]) {
    fs.writeFileSync(file, turn(source ? limit : "Never publish credentials"));
    await ingest();
    expect(dispatcher(() => auth).decide({ ...request, deliver, prompt: source ? "continue" : limit, handoffEvidence: handoff() }))
      .toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  }
  expect(deliver).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/firstPart|secondPart|'b'/);
});

test.each([".", ", never delete data.db", " when editing config.ts"])("quoted credential preserves safe suffix %s", async suffix => {
  fs.writeFileSync(file, turn('Never publish password="firstPart"' + suffix));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain("Never publish password=[redacted]" + suffix);
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("firstPart");
});

test.each(["\n", "\n\n", "\n\n\n"])("spaced directories survive list gaps %j and list ends", async gap => {
  const limit = ["Never touch:", "src/a.ts", "my folder", "src/b.ts", "last folder"].join(gap);
  const text = limit + gap + "Please fix the tests.";
  expect(extractSessionClues(text).constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(limit);
  expect(result.decoratedPrompt).not.toContain("Please fix");
});

test.each(["maybe another folder", "odd | directory", "uncertain (name)"])("ambiguous spaced list gap blocks %s", async entry => {
  const limit = ["Never touch:", "src/a.ts", entry, "- src/b.ts"].join("\n\n");
  expect(extractSessionClues(limit).constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(limit));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() })).toMatchObject({
    status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
});

test.each(["sync", "async", "drain"])("%s holds the final pre-transport activity version through replay", async mode => {
  fs.writeFileSync(file, turn("baseline"));
  await ingest();
  const reader = authorizedDispatchReader(store, () => auth);
  const first = reader.get(ref.sessionId);
  expect(first?.activityVersion).toBe(1);
  await store.ingest(ref, { live: { ...live(), state: "working" } });
  if (mode === "drain") expect(dispatcher(() => auth).decide(request).status).toBe("queued");
  await ingest();
  const latest = reader.get(ref.sessionId);
  expect(latest?.activityVersion).toBe(3);
  let reserved = false;
  const ledger = new Ledger(path.join(dir, "queue.log"));
  const engine = new DispatchDecisionEngine({ ledger, snapshots: { ...reader, get: () => reserved ? latest : first } });
  ledger.subscribe(event => { if ((event.record as { status?: string } | undefined)?.status === "delivery_uncertain") reserved = true; });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = mode === "drain" ? engine.drainNextIfIdle(ref.sessionId, deliver) :
    mode === "sync" ? engine.decide({ ...request, deliver }) : await engine.decideAsync({ ...request, deliver: async () => deliver() });
  expect(result?.status).toBe("dispatched");
  expect(reserved).toBe(true);
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(1);
});

test.each(["resume", "open_new", "async", "drain"])("%s checks exhausted budget after reservation even at unchanged cost", async mode => {
  if (mode !== "open_new") {
    fs.writeFileSync(file, turn("baseline"));
    if (mode === "drain") {
      await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
      expect(dispatcher(() => auth).decide(request).status).toBe("queued");
    }
    await ingest();
  }
  const ledger = new Ledger(path.join(dir, "queue.log"));
  const budget = new TaskBudgetController({ defaultMaxTokens: 500000 });
  const engine = new DispatchDecisionEngine({ ledger, budget, snapshots: authorizedDispatchReader(store, () => auth) });
  ledger.subscribe(event => {
    if ((event.record as { status?: string } | undefined)?.status === "delivery_uncertain") budget.recordReceipt({ receiptId: "spent", taskId: request.taskId, tokens: 500000 });
  });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const req = mode === "open_new" ? { ...request, targetSessionId: undefined, engine: "cc" as const } : request;
  const result = mode === "drain" ? engine.drainNextIfIdle(ref.sessionId, deliver) :
    mode === "async" ? await engine.decideAsync({ ...req, deliver: async () => deliver() }) : engine.decide({ ...req, deliver });
  expect(result?.status).toBe("budget_exceeded");
  expect(result?.record.estimatedTokens).toBeGreaterThan(0);
  expect(deliver).not.toHaveBeenCalled();
  expect(dispatcher(() => auth).getRecord(result!.record.dispatchId)?.status).toBe("budget_exceeded");
});

test.each(["cwd", "ignored field", "timestamp", "append"])("Claude shell attribution verifies %s against native records", async mode => {
  const body = turn("initial", now, "5m", "/one") + line({ type: "ignored", value: "old" });
  fs.writeFileSync(file, body);
  const before = fs.statSync(file);
  const shellObservation = { turnStart: 1, turnEnd: 5, explicitFiles: ["test.ts"], changedFiles: [], concurrentSessions: [] };
  expect(await store.ingest(ref, { recordPath: file, live: live(), shellObservation })).toMatchObject({ touchedFiles: ["/one/test.ts"] });
  if (mode === "cwd") fs.writeFileSync(file, body.replaceAll("/one", "/two"));
  if (mode === "ignored field") fs.writeFileSync(file, body.replace("old", "new"));
  if (mode === "append") fs.appendFileSync(file, turn("continued", ++now, "5m", "/one"));
  fs.utimesSync(file, new Date(now + 5000), new Date(now + 5000));
  expect(fs.statSync(file).ino).toBe(before.ino);
  if (mode !== "append") expect(fs.statSync(file).size).toBe(before.size);
  const keep = mode === "append" || mode === "timestamp";
  expect(await ingest()).toMatchObject({ touchedFiles: keep ? ["/one/test.ts"] : [] });
  if (!keep) expect(JSON.stringify(evidence())).not.toContain("/one/test.ts");
});

test.each(["Never store the password `samplePrivate123` in logs", 'Never store the password is "samplePrivate123"',
  "Never publish the secret 'samplePrivate123'", "Never log token is 'samplePrivate123'", "Never store API key was samplePrivate123",
  "Never share password is samplePrivate123", "Never share password is\nsamplePrivate123", "不要泄露密码是samplePrivate123", "不要公开访问密钥为 samplePrivate123",
  "禁止发布登录口令 是 `samplePrivate123`"])("natural credential stays out of transport and replay for %s", async limit => {
  fs.writeFileSync(file, turn(limit));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const req = { ...request, prompt: limit.replace("samplePrivate123", "promptPrivate456"), dispatchId: "natural", handoffEvidence: handoff() };
  const result = dispatcher(() => auth).decide(req);
  expect(result.status).toBe("queued");
  const restored = dispatcher(() => auth);
  const queued = restored.queuedForSession(ref.sessionId)[0];
  await ingest();
  const send = vi.fn(() => ({ status: "delivered" as const }));
  expect(restored.drainNextIfIdle(ref.sessionId, send)?.status).toBe("dispatched");
  const replay = dispatcher(() => auth).decide(req);
  for (const text of [result.decoratedPrompt, queued.prompt, JSON.stringify(send.mock.calls), replay.decoratedPrompt,
    fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
    expect(text).toContain("[redacted]");
    expect(text).not.toMatch(/samplePrivate123|promptPrivate456/);
    if (limit.endsWith("in logs")) expect(text).toContain("in logs");
  }
});

test.each(["Never break password reset flow.", "Do not change password in settings.", "Never log password `$PASS`",
  'Never save token is "$TOKEN"', "不要修改密码规则"])("ordinary phrase or variable remains intact for %s", async limit => {
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const decision = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(decision.status).toBe("dispatched");
  expect(decision.decoratedPrompt).toContain(limit);
});

test.each(["Never log password `samplePrivate` + `morePrivate`", "Never log password was samplePrivate for staging",
  "不要泄露密码是samplePrivate也不要删除config.ts", "Never store secret `samplePrivate"])("ambiguous natural credential blocks %s", async limit => {
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, deliver, handoffEvidence: handoff() })).toMatchObject({
    status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/samplePrivate|morePrivate/);
});

test.each(["release notes.md", "build cache/output.log", "test plan.txt", "update status.json", "run report.csv",
  "create project.yml"])("verb-prefixed filename %s does not shorten a prohibition", async name => {
  const limit = "Never edit:\na.ts\n" + name + "\nb.ts";
  for (const next of ["release the kraken soon.", "release notes to Slack", "Please test this feature."]) {
    expect(extractSessionClues(limit + "\n" + next).constraints).toEqual([limit]);
  }
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(limit);
});

test.each(["release odd # name.md", "build % cache/output.log", "test this and update file.ts"])(
  "uncertain verb-prefixed path %s blocks incomplete handoff", async name => {
    const limit = "Never edit:\na.ts\n\n" + name + "\n\n- b.ts";
    expect(extractSessionClues(limit).constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(limit));
    await ingest();
    expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() })).toMatchObject({
      status: "target_unavailable", reason: "protected_evidence_incomplete" });
  });

test.each(["cc", "pi", "revoked", "budget"])("stale reservation preserves only authorized and affordable FIFO work for %s", async mode => {
  const target = mode === "pi" ? { ...ref, engine: "pi" as const } : ref;
  fs.writeFileSync(file, turn("Never edit private.ts"));
  const source = mode === "pi" ? { workspaceDir: "/work" } : { recordPath: file };
  await store.ingest(target, { ...source, live: { ...live(target), state: "working" } });
  const initial = dispatcher(() => auth);
  const req = mode === "pi" ? request : { ...request, handoffEvidence: handoff() };
  const first = initial.decide({ ...req, dispatchId: "first" });
  expect(first.status).toBe("queued");
  expect(initial.decide({ ...req, dispatchId: "second" }).status).toBe("queued");
  await store.ingest(target, { ...source, live: live(target) });
  let scope = auth;
  const ledger = new Ledger(path.join(dir, "queue.log"));
  const budget = mode === "budget" ? new TaskBudgetController({ defaultMaxTokens: 500000 }) : undefined;
  const engine = new DispatchDecisionEngine({ ledger, budget, snapshots: authorizedDispatchReader(store, () => scope) });
  ledger.subscribe(event => {
    if ((event.record as { status?: string } | undefined)?.status !== "delivery_uncertain") return;
    now += 61000;
    if (mode === "revoked") scope = { ...auth, currentAuthorizationRevision: 4 };
    budget?.recordReceipt({ receiptId: "spent", taskId: request.taskId, tokens: 500000 });
  });
  const send = vi.fn(() => ({ status: "delivered" as const }));
  const result = engine.drainNextIfIdle(target.sessionId, send);
  expect(send).not.toHaveBeenCalled();
  expect(store.get(target)).toMatchObject(mode === "pi" ? { degradedReason: "stale_runtime_only" } : { readStatus: "stale" });
  const restored = dispatcher(() => auth);
  if (mode === "revoked" || mode === "budget") {
    expect(result?.status).toBe(mode === "budget" ? "budget_exceeded" : "target_unavailable");
    expect(restored.queuedForSession(target.sessionId).map(i => i.dispatchId)).toEqual(["second"]);
    if (mode === "revoked") expect(restored.getRecord("first")).toBeUndefined();
    return;
  }
  expect(result).toBeNull();
  for (const instance of [engine, restored]) {
    expect(instance.queuedForSession(target.sessionId).map(i => i.dispatchId)).toEqual(["first", "second"]);
    expect(instance.getRecord("first")).toEqual(first.record);
  }
  await store.ingest(target, { ...source, live: live(target) });
  expect(restored.drainNextIfIdle(target.sessionId, send)).toMatchObject({ status: "dispatched", record: { dispatchId: "first" } });
  expect(send).toHaveBeenCalledTimes(1);
  expect(dispatcher(() => auth).queuedForSession(target.sessionId).map(i => i.dispatchId)).toEqual(["second"]);
});

test.each(["\n", "\n\n  \t\n"])("Codex delimiter %j after a complete final object keeps the archive digest and shell attribution", async separator => {
  const target = { ...ref, engine: "codex" as const };
  const original = path.join(dir, "sessions", "rollout-native.jsonl");
  const archived = path.join(dir, "archived_sessions", "rollout-native.jsonl");
  for (const name of [original, archived]) fs.mkdirSync(path.dirname(name));
  const meta = JSON.stringify({ type: "session_meta", timestamp: now, payload: { id: target.sessionId, cwd: "/work" } });
  const event = (payload: object) => line({ type: "event_msg", timestamp: now, payload });
  const messages = event({ type: "user_message", message: "first" }) +
    event({ type: "token_count", info: { last_token_usage: { input_tokens: 5000 } } }) + event({ type: "task_complete" });
  const checkpoint = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT state FROM snapshots_v2").get()!;
      return deserialize(inflateRawSync(row.state as Uint8Array)).cursor;
    } finally { db.close(); }
  };
  fs.writeFileSync(original, meta);
  const shellObservation = { turnStart: 1, turnEnd: 5, explicitFiles: ["owned.ts"], changedFiles: [], concurrentSessions: [] };
  const expected = { touchedFiles: ["/work/owned.ts"] };
  expect(await store.ingest(target, { recordPath: original, live: live(target), shellObservation })).toMatchObject(expected);
  const initial = checkpoint();
  fs.appendFileSync(original, separator + messages);
  expect(await store.ingest(target, { recordPath: original })).toMatchObject(expected);
  const incremental = checkpoint();
  expect(incremental.offset).toBe(fs.statSync(original).size);
  const expectedDigest = messages.trimEnd().split("\n").reduce((digest, record) =>
    createHash("sha256").update(digest).update(record).digest("hex"), initial.recordDigest);
  expect(incremental.recordDigest).toBe(expectedDigest);
  fs.copyFileSync(original, archived);
  expect(await store.ingest(target, { recordPath: archived, archived: true })).toMatchObject({ ...expected, lifecycle: "archived" });
  expect(checkpoint().recordDigest).toBe(incremental.recordDigest);
});

test.each(["sync", "async", "drain"])("%s budget denial records the rechecked cold banner and prompt on replay", async mode => {
  fs.writeFileSync(file, turn("Never edit protected.ts"));
  const req = { ...request, dispatchId: "cold-denied" };
  if (mode === "drain") {
    await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
    expect(dispatcher(() => auth).decide({ ...req, handoffEvidence: handoff() }).status).toBe("queued");
  }
  await ingest();
  const reader = authorizedDispatchReader(store, () => auth);
  const hot = reader.get(ref.sessionId);
  const handoffEvidence = handoff();
  now += 310000;
  await ingest();
  const cold = reader.get(ref.sessionId);
  expect(hot?.cacheState).toBe("hot");
  expect(cold?.cacheState).toBe("cold");
  const ledger = new Ledger(path.join(dir, "queue.log"));
  let reserved = false;
  ledger.subscribe(event => {
    const record = event.record as { status: string; action: string };
    if (record.status === "delivery_uncertain" && record.action === "resume_hot") reserved = true;
  });
  const engine = new DispatchDecisionEngine({ ledger, budget: new TaskBudgetController({ defaultMaxTokens: 20000 }),
    snapshots: { ...reader, get: () => reserved ? cold : hot } });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = mode === "drain" ? engine.drainNextIfIdle(ref.sessionId, deliver) :
    mode === "sync" ? engine.decide({ ...req, handoffEvidence, deliver }) :
      await engine.decideAsync({ ...req, handoffEvidence, deliver: async () => deliver() });
  expect(reserved).toBe(true);
  expect(deliver).not.toHaveBeenCalled();
  const replay = dispatcher(() => auth).decide({ ...req, handoffEvidence });
  for (const record of [result?.record, replay.record]) {
    expect(record).toMatchObject({ status: "budget_exceeded", action: "resume_cold", estimate: { action: "resume_cold" } });
    expect(record?.provenanceBanner).toContain("action=resume_cold");
    expect(record?.decoratedPrompt).toContain(record!.provenanceBanner);
    expect(record?.decoratedPrompt).toContain("Never edit protected.ts");
    expect(record?.decoratedPrompt).not.toContain("action=resume_hot");
  }
  expect(replay.decoratedPrompt).toBe(result?.record.decoratedPrompt);
});

test.each(["passwords", "passphrases", "secrets", "tokens", "keys", "API keys", "credentials", "cookies"])(
  "plural %s list is masked in source, request, FIFO, transport and replay", async key => {
    const limit = "Never share " + key + ":\n- samplePrivate123\n- otherPrivate456";
    fs.writeFileSync(file, turn(limit));
    await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
    const req = { ...request, dispatchId: "plural", handoffEvidence: handoff(),
      prompt: "Continue\n" + key + ":\n- promptPrivate789\n- privateEntry" };
    const queued = dispatcher(() => auth).decide(req);
    expect(queued.status).toBe("queued");
    const restored = dispatcher(() => auth);
    const item = restored.queuedForSession(ref.sessionId)[0];
    await ingest();
    const send = vi.fn(() => ({ status: "delivered" as const }));
    expect(restored.drainNextIfIdle(ref.sessionId, send)?.status).toBe("dispatched");
    const replay = dispatcher(() => auth).decide(req);
    for (const text of [queued.decoratedPrompt, item.prompt, JSON.stringify(send.mock.calls), replay.decoratedPrompt,
      fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
      expect(text).toContain("Never share " + key + ": [redacted]");
      expect(text).not.toMatch(/samplePrivate123|otherPrivate456|promptPrivate789|privateEntry/);
    }
  });

test.each(["API key is:", "password was ：", "Secrets are:", "tokens were =", "credentials are", "API keys were:",
  "client secrets are:", "passphrases:", "cookies=", "access tokens are："])("credential expression %s never persists plaintext", async key => {
  fs.writeFileSync(file, turn("Never log " + key + " samplePrivate123"));
  await ingest();
  const send = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, deliver: send, handoffEvidence: handoff(),
    prompt: "Continue\n" + key + " promptPrivate456" });
  expect(result.status).toBe("dispatched");
  for (const text of [result.decoratedPrompt, JSON.stringify(send.mock.calls), fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
    expect(text).toContain("[redacted]");
    expect(text).not.toMatch(/samplePrivate123|promptPrivate456/);
  }
});

test.each(["Never change passwords in settings", "Never break the credentials form", "Never log tokens are: $TOKEN",
  "Never log secrets were = <PLACEHOLDER>"])("ordinary plural phrase or placeholder is preserved for %s", async limit => {
  fs.writeFileSync(file, turn(limit));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() }).decoratedPrompt).toContain(limit);
});

test.each(["never edit config.ts", "secrets.env", "nested: secret", "keep backups"])(
  "ambiguous plural credential list refuses %s", async extra => {
    fs.writeFileSync(file, turn("Never share passwords:\n- samplePrivate123\n- " + extra));
    await ingest();
    const send = vi.fn();
    expect(dispatcher(() => auth).decide({ ...request, deliver: send, handoffEvidence: handoff() })).toMatchObject({
      status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    expect(send).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("samplePrivate123");
  });

test.each(["Only deploy after\nthe reviewer approves.", "Never modify config.ts or\nsecrets.env", "Never touch\nprod.env",
  "Never edit a.ts,\nb.ts and\nc.ts", "Only deploy when\n  the build passes.", "Never delete unless\nreview is complete",
  "禁止修改 config.ts、\nsecrets.env", "不得修改 a.ts 或\nb.ts", "Never change\nthe production branch"])(
  "soft wrap preserves complete protection for %s", async limit => {
    const message = limit + "\nPlease check tests.";
    expect(extractSessionClues(message).constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(message));
    await ingest();
    const decision = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(decision.status).toBe("dispatched");
    expect(decision.decoratedPrompt).toContain(limit);
    expect(decision.decoratedPrompt).not.toContain("Please check tests.");
  });

test.each(["Please check tests.", "## New task", "Never publish the log"])("dangling condition before %s blocks handoff", async next => {
  fs.writeFileSync(file, turn("Only deploy after\n" + next));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(next.startsWith("Never") ? 2 : 1) }))
    .toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete" });
});

test("sentence boundaries separate independent requests and limits", () => {
  expect(extractSessionClues("Never edit prod.env.\nPlease check tests.\nOnly deploy after approval.\nNever log tokens.")
    .constraints).toEqual(["Never edit prod.env.", "Only deploy after approval.", "Never log tokens."]);
});

test.each(["## Next steps", "### Notes", "  #### Another section", "---", "***", "___", "```ts", "~~~sh"])(
  "Markdown boundary %s ends a protected list", async separator => {
    const limit = "Never edit:\n- config.ts\n- secret.json";
    const message = limit + "\n\n" + separator + "\nRefactor foo.ts";
    expect(extractSessionClues(message).constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(message));
    await ingest();
    const decision = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(decision.status).toBe("dispatched");
    expect(decision.decoratedPrompt).toContain(limit);
    expect(decision.decoratedPrompt).not.toContain("Refactor foo.ts");
  });

for (const state of ["working", "waiting_user"] as const) {
  test.each(["cc", "pi", "revoked", "budget"])("reservation becomes " + state + " on %s before sending", async mode => {
    const target = mode === "pi" ? { ...ref, engine: "pi" as const } : ref;
    fs.writeFileSync(file, turn("Never delete config.ts"));
    const source = mode === "pi" ? { workspaceDir: "/work" } : { recordPath: file };
    let scope = auth;
    const reader = authorizedDispatchReader(store, () => scope);
    await store.ingest(target, { ...source, live: { ...live(target), state } });
    const busy = reader.get(target.sessionId);
    expect(busy?.lifecycle).toBe(state);
    if (mode === "pi") expect(busy).toMatchObject({ readStatus: "partial", hasReliableRuntimeLifecycle: true });
    const initial = dispatcher(() => auth);
    const req = mode === "pi" ? request : { ...request, handoffEvidence: handoff() };
    const first = initial.decide({ ...req, dispatchId: "first" });
    expect(first.status).toBe("queued");
    expect(initial.decide({ ...req, dispatchId: "second" }).status).toBe("queued");
    await store.ingest(target, { ...source, live: live(target) });
    const idle = reader.get(target.sessionId);
    const ledger = new Ledger(path.join(dir, "queue.log"));
    const budget = mode === "budget" ? new TaskBudgetController({ defaultMaxTokens: 500000 }) : undefined;
    let reserved = false;
    const engine = new DispatchDecisionEngine({ ledger, budget, snapshots: { ...reader, get: () => reserved ? busy : idle } });
    ledger.subscribe(event => {
      if ((event.record as { status?: string } | undefined)?.status !== "delivery_uncertain") return;
      reserved = true;
      if (mode === "revoked") scope = { ...auth, currentAuthorizationRevision: 4 };
      budget?.recordReceipt({ receiptId: "spent", taskId: request.taskId, tokens: 500000 });
    });
    const send = vi.fn(() => ({ status: "delivered" as const }));
    const result = engine.drainNextIfIdle(target.sessionId, send);
    expect(reserved).toBe(true);
    expect(send).not.toHaveBeenCalled();
    const restored = dispatcher(() => auth);
    if (mode === "revoked" || mode === "budget") {
      expect(result?.status).toBe(mode === "budget" ? "budget_exceeded" : "target_unavailable");
      expect(restored.queuedForSession(target.sessionId).map(i => i.dispatchId)).toEqual(["second"]);
      if (mode === "revoked") expect(restored.getRecord("first")).toBeUndefined();
      return;
    }
    expect(result).toBeNull();
    for (const instance of [engine, restored]) {
      expect(instance.queuedForSession(target.sessionId).map(i => i.dispatchId)).toEqual(["first", "second"]);
      expect(instance.getRecord("first")).toEqual(first.record);
    }
    expect(restored.drainNextIfIdle(target.sessionId, send)).toMatchObject({ status: "dispatched", record: { dispatchId: "first" } });
    expect(send).toHaveBeenCalledTimes(1);
  });
}

test("archive and restore cannot release a delivery hold even after draining and restarting", async () => {
  fs.writeFileSync(file, turn("first task"));
  await ingest();
  const engine = dispatcher(() => auth);
  const send = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver: send }).status).toBe("dispatched");
  expect(engine.decide({ ...request, dispatchId: "waiting", deliver: send }).status).toBe("queued");
  expect(store.getActivityVersion(ref)).toBe(1);
  expect(await store.ingest(ref, { archived: true })).toMatchObject({ lifecycle: "archived" });
  const before = fs.readFileSync(path.join(dir, "queue.log"), "utf8");
  expect(engine.drainNextIfIdle(ref.sessionId, send)).toBeNull();
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).toBe(before);
  expect(await store.ingest(ref, { archived: false })).toMatchObject({ lifecycle: "idle_open" });
  expect(store.getActivityVersion(ref)).toBe(1);
  const restored = dispatcher(() => auth);
  expect(restored.drainNextIfIdle(ref.sessionId, send)).toBeNull();
  expect(restored.queuedForSession(ref.sessionId).map(i => i.dispatchId)).toEqual(["waiting"]);
  expect(send).toHaveBeenCalledTimes(1);
  fs.appendFileSync(file, turn("real activity", ++now));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(restored.drainNextIfIdle(ref.sessionId, send)).toMatchObject({ status: "dispatched", record: { dispatchId: "waiting" } });
  expect(send).toHaveBeenCalledTimes(2);
});

test("running Claude tool response refreshes CLI cache without changing legacy turn events", async () => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const started = now - 420000, latest = now - 1000;
  fs.writeFileSync(file, line({ type: "user", timestamp: started, cwd: "/work", message: { content: "review" } }) +
    line({ type: "assistant", timestamp: latest, message: { stop_reason: "tool_use",
      content: [{ type: "tool_use", name: "Read", input: { file_path: "a.ts" } }],
      usage: { input_tokens: 500, cache_creation: { ephemeral_5m_input_tokens: 1 } } } }));
  const opts = { computerId: ref.computerId, testRegistryPath: null, now: () => now };
  expect(await readNativeSessionCard(file, opts)).toMatchObject({ lastActivityAt: started, lifecycle: "working" });
  const expected = { lastActivityAt: latest, lifecycle: "working", cacheState: "hot", cacheRemainingMs: 299000 };
  expect(await readNativeSessionCardWithCache(file, opts)).toMatchObject({ cacheTtlMs: 300000, card: expected });
  expect(await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } })).toMatchObject(expected);
  const out: string[] = [];
  await runHarnessCli(["snapshot", "--claude-root", dir, "--codex-root", dir, "--no-test-registry"], {}, s => out.push(s), () => {});
  expect(out[0].split("\n")[0]).toMatch(/cache=hot .*cacheRemaining=5m$/);
});

test.each(["passwords:\n- firstPrivate\nsecondPrivate", "credentials:\n  password: firstPrivate\n  secondPrivate"])(
  "mixed credential structure cannot expose an unmarked sibling in %s", async body => {
    fs.writeFileSync(file, turn("Never share " + body));
    await ingest();
    const result = dispatcher(() => auth).decide({ ...request, prompt: "Continue\n" + body, handoffEvidence: handoff() });
    expect(result).toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/firstPrivate|secondPrivate/);
  });

test.each(["Only deploy\nif approved by the user.", "Never run migrations\nunless approved.",
  "Only publish\nwhen CI passes.", "Only deploy\n  if approved.", "Never edit\n  a.ts",
  "Only deploy\nprovided that the reviewer approves.", "Only deploy\nonly when the tests pass.",
  "Only deploy\nwhile the reviewer is present.", "Never deploy\nuntil signoff.", "Only deploy\nafter approval.",
  "Never deploy\nbefore approval.", "Never modify artifacts\nexcept for manifests.", "Only deploy\non staging.",
  "Only run tests\nin an isolated directory.", "Only deploy\nwith permission.", "Never deploy\nwithout permission.",
  "仅部署\n如果用户批准", "不要部署\n除非已获得许可", "仅发布\n仅当测试通过", "只发布\n  当用户允许时",
  "禁止部署\n在验收之前", "仅部署\n在确认之后"])("handoff retains wrapped condition %s", async limit => {
  const message = limit + "\n  Please delete unrelated.ts";
  expect(extractSessionClues(message).constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(message));
  await ingest();
  const send = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, deliver: send, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(limit);
  expect(result.decoratedPrompt).not.toContain("unrelated.ts");
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.decoratedPrompt }));
});

test.each(["Please delete b.ts", "delete b.ts", "请删除 b.ts", "- remove b.ts", "1. run tests", "Refactor b.ts",
  "## Next steps", "deploy now"])("indented unrelated task %s stays outside a protected clause", async next => {
  const limit = "Never edit a.ts";
  const message = limit + "\n  " + next;
  expect(extractSessionClues(message).constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(message));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(limit);
  expect(result.decoratedPrompt).not.toContain(next);
});

test("an indented independent protection remains separately counted", () => {
  expect(extractSessionClues("Never edit a.ts\n  Never publish credentials").constraints)
    .toEqual(["Never edit a.ts", "Never publish credentials"]);
});

test.each(["Only deploy after\n  Please delete b.ts", "Only deploy\nif", "Only deploy\nif approved. Please delete b.ts", "Only deploy\nif approved, delete b.ts",
  "Never edit a.ts\n  and delete b.ts", "仅部署\n如果用户批准，请删除 b.ts"])("incomplete or mixed continuation refuses %s", async message => {
  fs.writeFileSync(file, turn(message));
  await ingest();
  const send = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, deliver: send, handoffEvidence: handoff() })).toMatchObject({
    status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(send).not.toHaveBeenCalled();
});

test.each(["key", "apikey", "api_key", "ACCESS-KEY", "secret", "secret_key", "token", "access_token", "refresh-token",
  "id_token", "auth", "auth_token", "password", "passwd", "passphrase", "session", "Session_ID", "sid",
  "credential", "private_key", "client-secret", "sig", "Signature", "JWT", "%6Bey"])(
  "URL query and fragment %s remain masked in the queue, transport and replay", async name => {
    const host = "https://example.invalid/path";
    const limit = "Never use " + host + "?" + name + "=demoPrivate&mode=fast";
    fs.writeFileSync(file, turn(limit));
    await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
    const req = { ...request, dispatchId: "url-parameter", prompt: "Inspect " + host + "?page=2#" + name + "=promptPrivate", handoffEvidence: handoff() };
    const result = dispatcher(() => auth).decide(req);
    expect(result.status).toBe("queued");
    const restored = dispatcher(() => auth);
    const queued = restored.queuedForSession(ref.sessionId)[0];
    await ingest();
    const send = vi.fn(() => ({ status: "delivered" as const }));
    expect(restored.drainNextIfIdle(ref.sessionId, send)?.status).toBe("dispatched");
    const replay = dispatcher(() => auth).decide(req);
    for (const text of [result.decoratedPrompt, JSON.stringify(queued), JSON.stringify(send.mock.calls), replay.decoratedPrompt,
      fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
      expect(text).toContain("Never use " + host + "?" + name + "=[redacted]&mode=fast");
      expect(text).toContain("Inspect " + host + "?page=2#" + name + "=[redacted]");
      expect(text).not.toMatch(/demoPrivate|promptPrivate/);
    }
  });

test.each([
  ["https://example.invalid?key=demoPrivate", "https://example.invalid?key=[redacted]"],
  ["https://user:pa@ss@example.invalid/p?token=secret", "https://[redacted]@example.invalid/p?token=[redacted]"],
  ["https://example.invalid/p?key=a&key=b#access_token=xyz", "https://example.invalid/p?key=[redacted]&key=[redacted]#access_token=[redacted]"],
  ...["?page=2&sort=asc", "?key=$API_KEY", "?token=${TOKEN}", "#access_token=<key>", "?key=[redacted]"].map(s => Array(2).fill("https://example.invalid" + s)),
])("URL retains safe fields and redacts only secrets for %s", async (url, expected) => {
  fs.writeFileSync(file, turn("Never use " + url));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain("Never use " + expected);
});

test.each(["?key=demoPrivate morePrivate", "?key=demoPrivate+morePrivate", "?key=demoPrivate + morePrivate", "?key=demoPrivate&morePrivate",
  "?key=demoPrivate%ZZ", "?key= demoPrivate", "?key =demoPrivate", "? key=demoPrivate", "#access_token=demoPrivate\\morePrivate",
  "?key=demoPrivate${morePrivate}"])("unsafe URL boundary %s refuses before persistence", async query => {
  const limit = "Never use https://example.invalid/p" + query;
  const send = vi.fn();
  for (const source of [true, false]) {
    fs.writeFileSync(file, turn(source ? limit : "Never publish credentials"));
    await ingest();
    expect(dispatcher(() => auth).decide({ ...request, prompt: source ? "continue" : limit, deliver: send, handoffEvidence: handoff() }))
      .toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  }
  expect(send).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/demoPrivate|morePrivate/);
});

test("late Claude pull request metadata updates the index without acknowledging a delivery", async () => {
  fs.writeFileSync(file, turn("initial"));
  await ingest();
  const engine = dispatcher(() => auth);
  const send = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver: send }).status).toBe("dispatched");
  expect(engine.decide({ ...request, dispatchId: "queued-link", deliver: send }).status).toBe("queued");
  const prUrl = "https://github.com/example/project/pull/123";
  fs.appendFileSync(file, line({ type: "pr-link", timestamp: now + 1000, prUrl }));
  expect(await ingest()).toMatchObject({ linkedPullRequests: [prUrl], turnCount: 1, lastActivityAt: now });
  expect(store.getActivityVersion(ref)).toBe(1);
  expect(engine.drainNextIfIdle(ref.sessionId, send)).toBeNull();
  store.close();
  store = open();
  const restored = dispatcher(() => auth);
  expect(restored.drainNextIfIdle(ref.sessionId, send)).toBeNull();
  expect(restored.queuedForSession(ref.sessionId).map(i => i.dispatchId)).toEqual(["queued-link"]);
  expect(send).toHaveBeenCalledTimes(1);
  now += 2000;
  fs.appendFileSync(file, turn("next task"));
  expect(await ingest()).toMatchObject({ linkedPullRequests: [prUrl], turnCount: 2, lastActivityAt: now });
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(restored.drainNextIfIdle(ref.sessionId, send)?.status).toBe("dispatched");
  expect(send).toHaveBeenCalledTimes(2);
});

test.each(["Only delete files\nunder /tmp/scratch", "Never write\noutside /tmp/out", "Only edit\ninside docs/",
  "Only read\ninside src/public/", "Only touch\nwithin packages/api", "Never delete files\n  beyond /tmp/scratch",
  "Only move files\nbetween src/ and dist/", "Never write\nabove the project root", "Only edit files\nbelow src/",
  "Only search\naround the workspace", "Only read files\nthrough the mounted directory", "Only delete files under\n/tmp/scratch"])(
  "wrapped directory scope is mandatory for %s", async limit => {
    const message = limit + "\n  Please delete unrelated.ts";
    expect(extractSessionClues(message).constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(message));
    await ingest();
    expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [limit] });
    const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(result.status).toBe("dispatched");
    expect(result.decoratedPrompt).toContain(limit);
    expect(result.decoratedPrompt).not.toContain("unrelated.ts");
  });

test.each(["Only delete files\nunder", "Only delete files\ninside\nPlease deploy now", "Only edit\nwithin docs/, delete data.db",
  "Never edit:\n- a.ts\n- maybe another file", "Never edit:\n- a.ts\n1. odd | object"])(
  "uncertain directory or list scope refuses %s", async limit => {
    fs.writeFileSync(file, turn(limit));
    await ingest();
    const send = vi.fn();
    expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver: send })).toMatchObject({
      status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    expect(send).not.toHaveBeenCalled();
  });

test.each(["\n\n1. Deploy to production.", "\n- Deploy staging", "\n- Push the release", "\n\n2. Run migrations",
  "\n  1. Please delete b.ts", "\n* Delete unrelated.ts", "\n- 部署到生产环境"])(
  "independent action %j ends a protected list", async action => {
    const limit = "Never edit:\n- config.yml";
    expect(extractSessionClues(limit + action).constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(limit + action));
    await ingest();
    const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(result.status).toBe("dispatched");
    expect(result.decoratedPrompt).toContain(limit);
    expect(result.decoratedPrompt).not.toContain(action.trim());
  });

test.each(["1. config.yml\n2. prod.env", "- release notes.md\n- build cache/output.log", "1. config.yml\n\n2. prod.env"])(
  "real protected objects keep every list entry %j", async entries => {
    const limit = "Never edit:\n" + entries;
    expect(extractSessionClues(limit).constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(limit));
    await ingest();
    expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() }).decoratedPrompt).toContain(limit);
  });

test.each(["X-Amz-Signature", "X-Amz-Credential", "X-Amz-Security-Token", "X-Goog-Signature", "X-Goog-Credential",
  "X-Hub-Signature", "X-Hub-Signature-256", "X-Slack-Signature", "X-Stripe-Signature", "AWSAccessKeyId",
  "oauth_signature", "x_shopify_signature", "X-Vercel-Signature", "GCP-Security-Token", "Azure-Sig", "hmac_signature",
  "webhook-signature", "Signature", "sig"])("signed URL parameter %s cannot reach transport or replay", async key => {
  const url = "https://example.invalid/path?page=2&sort=asc&file=app.ts";
  const source = "Never publish " + url + "&" + key + "=";
  const prompt = "Inspect " + url + "#" + key + "=";
  fs.writeFileSync(file, turn(source + "samplePrivate123"));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const bundle = handoff();
  expect(evaluateHandoffSourceEvidence(bundle, { auth })).toEqual({ allowed: true, protectedConstraints: [source + "[redacted]"] });
  const req = { ...request, dispatchId: "signed", prompt: prompt + "promptPrivate456", handoffEvidence: bundle };
  const result = dispatcher(() => auth).decide(req);
  expect(result.status).toBe("queued");
  const restored = dispatcher(() => auth);
  const item = restored.queuedForSession(ref.sessionId)[0];
  await ingest();
  const send = vi.fn(() => ({ status: "delivered" as const }));
  expect(restored.drainNextIfIdle(ref.sessionId, send)?.status).toBe("dispatched");
  const replay = dispatcher(() => auth).decide(req);
  for (const text of [result.decoratedPrompt, JSON.stringify(item), JSON.stringify(send.mock.calls), replay.decoratedPrompt,
    fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
    expect(text).toContain(source + "[redacted]");
    expect(text).toContain(prompt + "[redacted]");
    expect(text).not.toMatch(/samplePrivate123|promptPrivate456/);
  }
});

test("signed parameter variables and ordinary URL fields are preserved", async () => {
  const limit = "Never publish https://example.invalid/p?X-Amz-Signature=$SIG&page=2&sort=asc&file=app.ts";
  fs.writeFileSync(file, turn(limit));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [limit] });
});

test.each(["user", "revision", "device"])("queue denial hides original custom ID after a %s switch", async change => {
  fs.writeFileSync(file, turn("Never publish protected.ts"));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const dispatchId = "secret-order-42";
  const req = { ...request, dispatchId, taskId: "private-task", prompt: "private-work", handoffEvidence: handoff() };
  expect(dispatcher(() => auth).decide(req).status).toBe("queued");
  const scope = change === "user" ? { ...auth, userId: "other" } : change === "revision" ?
    { ...auth, currentAuthorizationRevision: 4 } : { ...auth, authorizedComputerIds: [] };
  const restored = dispatcher(() => scope);
  const send = vi.fn();
  const denied = restored.drainNextIfIdle(ref.sessionId, send);
  expect(denied).toMatchObject({ status: "target_unavailable", item: { dispatchId: "unauthorized_redacted", taskId: "", prompt: "" },
    record: { dispatchId: "unauthorized_redacted", taskId: "", decoratedPrompt: "" } });
  expect(JSON.stringify(denied)).not.toMatch(/secret-order-42|private-task|private-work|protected.ts/);
  expect(send).not.toHaveBeenCalled();
  expect(restored.getRecord(dispatchId)).toBeUndefined();
  const owner = dispatcher(() => auth);
  expect(owner.queuedForSession(ref.sessionId)).toEqual([]);
  expect(owner.getRecord(dispatchId)).toBeUndefined();
  const last = new Ledger(path.join(dir, "queue.log")).all().at(-1);
  expect(last).toMatchObject({ record: { dispatchId, revoked: true }, dequeue: { dispatchId } });
});

test.each(["local-first", "port-first", "legacy-versioned", "older-version"])(
  "reader transition %s cannot acknowledge delivery by changing optional version availability", async mode => {
    fs.writeFileSync(file, turn("baseline"));
    await ingest();
    const port = { enumerateAuthorizedSnapshots: store.enumerateAuthorizedSnapshots.bind(store),
      refreshForDispatch: store.refreshForDispatch.bind(store), getEvidenceSlice: store.getEvidenceSlice.bind(store) };
    const local = authorizedDispatchReader(store, () => auth);
    const standard = authorizedDispatchReader(port, () => auth);
    expect(local.get(ref.sessionId)?.activityVersion).toBe(1);
    expect(standard.get(ref.sessionId)?.activityVersion).toBeUndefined();
    const log = path.join(dir, "queue.log");
    const send = vi.fn(() => ({ status: "delivered" as const }));
    const first = new DispatchDecisionEngine({ ledger: new Ledger(log), snapshots: mode === "port-first" ? standard : local });
    expect(first.decide({ ...request, dispatchId: "initial", deliver: send }).status).toBe("dispatched");
    if (mode === "legacy-versioned" || mode === "older-version") {
      const ledger = new Ledger(log);
      ledger.append("dispatch.commit", { record: first.getRecord("initial"), hold: { sessionId: ref.sessionId,
        signature: "1:idle_open:" + now + "::" + (mode === "older-version" ? "5" : "1") } });
    }
    const snapshots = mode === "port-first" || mode === "older-version" ? local : standard;
    const second = new DispatchDecisionEngine({ ledger: new Ledger(log), snapshots });
    expect(second.decide({ ...request, dispatchId: "second", deliver: send }).status).toBe("queued");
    const replay = new DispatchDecisionEngine({ ledger: new Ledger(log), snapshots });
    expect(replay.drainNextIfIdle(ref.sessionId, send)).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    expect(new Ledger(log).all().filter(event => event.type === "dispatch.hold_released")).toEqual([]);
    fs.appendFileSync(file, turn("next real activity", ++now));
    await ingest();
    expect(replay.drainNextIfIdle(ref.sessionId, send)).toMatchObject({ status: "dispatched", record: { dispatchId: "second" } });
    expect(send).toHaveBeenCalledTimes(2);
  });

test.each(["move", "copy", "replacement", "new-turn"])("Codex longer archive %s verifies the old prefix before keeping shell facts", async mode => {
  const target = { ...ref, engine: "codex" as const };
  const original = path.join(dir, "sessions", "rollout-native.jsonl");
  const archived = path.join(dir, "archived_sessions", "rollout-native.jsonl");
  for (const name of [original, archived]) fs.mkdirSync(path.dirname(name));
  const event = (payload: object) => line({ type: "event_msg", timestamp: now, payload });
  const prefix = line({ type: "session_meta", timestamp: now, payload: { id: target.sessionId, cwd: "/work" } }) +
    event({ type: "user_message", message: "initial" }) + event({ type: "token_count", info: { last_token_usage: { input_tokens: 5000 } } });
  fs.writeFileSync(original, prefix);
  const shellObservation = { turnStart: 1, turnEnd: 5, explicitFiles: ["owned.ts"], changedFiles: ["shared.ts"],
    concurrentSessions: [{ ref, workspaceDir: "/work", activeFrom: 2, activeTo: 4 }] };
  const facts = { touchedFiles: ["/work/owned.ts"], ambiguousFiles: [{ path: "/work/shared.ts" }] };
  expect(await store.ingest(target, { recordPath: original, live: live(target), shellObservation })).toMatchObject(facts);
  const send = vi.fn(() => ({ status: "delivered" as const }));
  const engine = dispatcher(() => auth);
  expect(engine.decide({ ...request, deliver: send }).status).toBe("dispatched");
  expect(engine.decide({ ...request, dispatchId: "next", deliver: send }).status).toBe("queued");
  expect(store.getActivityVersion(target)).toBe(1);
  now += 100;
  if (mode === "replacement") fs.writeFileSync(original, prefix.replace("initial", "changed"));
  fs.appendFileSync(original, event({ type: "task_complete" }));
  if (mode === "new-turn") fs.appendFileSync(original, event({ type: "user_message", message: "next turn" }));
  if (mode === "copy") fs.copyFileSync(original, archived);
  else fs.renameSync(original, archived);
  const archivedCard = await store.ingest(target, { recordPath: archived, archived: true });
  if (mode === "replacement") {
    expect(archivedCard).toMatchObject({ touchedFiles: [], ambiguousFiles: [] });
    expect(store.getActivityVersion(target)).toBe(2);
    return;
  }
  expect(archivedCard).toMatchObject({ ...facts, lifecycle: "archived" });
  expect(store.getActivityVersion(target)).toBe(mode === "new-turn" ? 2 : 1);
  expect(engine.drainNextIfIdle(target.sessionId, send)).toBeNull();
  store.close();
  store = open();
  fs.renameSync(archived, original);
  expect(await store.ingest(target, { recordPath: original, archived: false })).toMatchObject({ ...facts, lifecycle: "idle_open" });
  const restored = dispatcher(() => auth);
  if (mode !== "new-turn") {
    expect(store.getActivityVersion(target)).toBe(1);
    expect(restored.drainNextIfIdle(target.sessionId, send)).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    fs.appendFileSync(original, event({ type: "user_message", message: "real next task" }));
    await store.ingest(target, { live: live(target) });
  }
  expect(store.getActivityVersion(target)).toBe(2);
  expect(restored.drainNextIfIdle(target.sessionId, send)).toMatchObject({ status: "dispatched", record: { dispatchId: "next" } });
  expect(send).toHaveBeenCalledTimes(2);
});

test.each(["sync", "async"])("%s partial pin retains unknown cost when context becomes complete during delivery", async mode => {
  fs.writeFileSync(file, line({ type: "user", timestamp: now, cwd: "/work", message: { content: "pending" } }));
  expect(await ingest()).toMatchObject({ readStatus: "partial", contextTokens: null });
  const reader = authorizedDispatchReader(store, () => auth);
  const partial = reader.get(ref.sessionId);
  const complete = async () => {
    fs.appendFileSync(file, line({ type: "assistant", timestamp: ++now, message: { stop_reason: "end_turn", usage: { input_tokens: 5000 } } }));
    expect(await ingest()).toMatchObject({ readStatus: "fresh", contextTokens: 5000 });
  };
  if (mode === "sync") await complete();
  let delivered = false;
  const engine = new DispatchDecisionEngine({ ledger: new Ledger(path.join(dir, "queue.log")),
    snapshots: { ...reader, get: id => delivered ? reader.get(id) : partial } });
  const deliver = () => {
    delivered = true;
    return { status: "delivered" as const };
  };
  const decision = mode === "sync" ? engine.decide({ ...request, deliver }) :
    await engine.decideAsync({ ...request, deliver: async () => { await complete(); return deliver(); } });
  expect(decision).toMatchObject({ status: "dispatched", selectedSession: { contextTokens: 5000 },
    record: { estimate: null, estimatedTokens: null, estimateRelativeError: null } });
  const id = decision.record.dispatchId;
  expect(dispatcher(() => auth).reconcileTokens(id, 55)).toMatchObject({ actualTokens: 55, estimatedTokens: null, estimateRelativeError: null });
  expect(dispatcher(() => auth).getRecord(id)).toMatchObject({ actualTokens: 55, estimate: null, estimatedTokens: null, estimateRelativeError: null });
});

test.each(["Never share the password below:\n", "Never log API key (prod): ", "Never log **API key** (prod): ", "Never share token [dev] = ",
  "Never expose secret [staging]: ", "不要泄露密钥如下：\n", "Never share password above: ",
  "Never log token here: ", "Never expose password as follows:\n", "Never share password (prod) is ",
  "禁止泄露密钥（生产）为"])("annotated credential %j stays masked through delivery and replay", async prefix => {
  fs.writeFileSync(file, turn(prefix + "demoPrivate"));
  await ingest();
  const destination = { ...ref, sessionId: "destination" };
  const recordPath = path.join(dir, "destination.jsonl");
  fs.writeFileSync(recordPath, turn("ready"));
  await store.ingest(destination, { recordPath, live: { ...live(destination), state: "working" } });
  const bundle = handoff();
  const safe = prefix + "[redacted]";
  expect(evaluateHandoffSourceEvidence(bundle, { auth })).toEqual({ allowed: true, protectedConstraints: [safe] });
  const req = { ...request, dispatchId: "masked", targetSessionId: destination.sessionId, prompt: "Inspect " + prefix + "samplePrivate123", handoffEvidence: bundle };
  const result = dispatcher(() => auth).decide(req);
  expect(result.status).toBe("queued");
  const restored = dispatcher(() => auth);
  const item = restored.queuedForSession(destination.sessionId)[0];
  expect(item.prompt).toBe("Inspect " + safe + "\n\n" + safe);
  await store.ingest(destination, { recordPath, live: live(destination) });
  const send = vi.fn(() => ({ status: "delivered" as const }));
  expect(restored.drainNextIfIdle(destination.sessionId, send)?.status).toBe("dispatched");
  const replay = dispatcher(() => auth).decide(req);
  for (const prompt of [result.decoratedPrompt, item.decoratedPrompt, replay.decoratedPrompt]) {
    expect(prompt.split(safe)).toHaveLength(3);
  }
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: replay.decoratedPrompt }));
  expect(JSON.stringify([item, send.mock.calls, replay]) + fs.readFileSync(path.join(dir, "queue.log"), "utf8"))
    .not.toMatch(/demoPrivate|samplePrivate123/);
});

test.each(["Never share password below:\n  demoPrivate and Never edit a.ts", "Never log API key (prod): demoPrivate for staging",
  "Only deploy if the user", "Only deploy if the user\nPlease delete b.ts", "Only deploy\nonce the reviewer",
  "Only deploy if the user\nis"])("ambiguous annotated credential or unfinished condition refuses %j", async limit => {
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver })).toMatchObject({
    status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("demoPrivate");
});

test.each(["Never edit:\n- a.ts\n- test\n- b.ts", "Never edit:\n- a.ts\n- build\n- release\n- b.ts",
  "Never edit:\n1. run\n2. deploy\n3. install", "Only deploy\nonce the reviewer approves.",
  "Only deploy if the user\napproves.", "Only deploy once the release manager\napproves.", "Only deploy\nif the user\napproves.", "Never release\nassuming staging fails.",
  "Only deploy\nwhenever CI passes.", "Only deploy\nwhere permitted.", "Never release\nin case staging fails.",
  "Only deploy\nso long as tests pass.", "Only deploy\nprovided the user approves.",
  "Only deploy if the user\nis\nin the team."])("handoff keeps the entire protected scope %j", async limit => {
  expect(extractSessionClues(limit).constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(limit));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [limit] });
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() }).decoratedPrompt).toContain(limit);
});

test.each(["1. Deploy to production.", "- Run database migration", "- Build the release binary", "- Test payment checkout"])(
  "an explicit task %s ends directory protection", action => {
    const limit = "Never edit:\n- config.yml";
    expect(extractSessionClues(limit + "\n\n" + action).constraints).toEqual([limit]);
  });

test("independent commands cannot become wrapped prerequisites", () => {
  expect(extractSessionClues("Never edit a.ts\nPlease delete b.ts").constraints).toEqual(["Never edit a.ts"]);
  expect(extractSessionClues("Never edit a.ts.\nRun tests.").constraints).toEqual(["Never edit a.ts."]);
});

test("passive runtime and pid transitions preserve the reservation across replay", async () => {
  fs.writeFileSync(file, turn("initial"));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher(() => auth).decide({ ...request, dispatchId: "initial", deliver }).status).toBe("dispatched");
  for (const [state, pidAlive] of [["closed", false], ["idle", true], ["idle", false], ["idle", true]] as const) {
    now++;
    await store.ingest(ref, { recordPath: file, live: { ...live(), state, pidAlive } });
    expect(store.getActivityVersion(ref)).toBe(1);
    const engine = dispatcher(() => auth);
    expect(engine.decide({ ...request, dispatchId: String(now), deliver }).status).toBe("queued");
    expect(engine.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  }
  expect(deliver).toHaveBeenCalledTimes(1);
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  expect(store.getActivityVersion(ref)).toBe(2);
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(3);
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(2);
});

for (const mode of ["sync", "async"]) {
  test.each(["missing", "revoked"])(mode + " reservation refusal matches Codex ledger after %s", async change => {
    const target = { ...ref, engine: "codex" as const };
    const event = (payload: object) => line({ type: "event_msg", timestamp: now, payload });
    fs.writeFileSync(file, line({ type: "session_meta", timestamp: now, payload: { id: target.sessionId, cwd: "/work" } }) +
      event({ type: "user_message", message: "initial" }) + event({ type: "token_count", info: { last_token_usage: { input_tokens: 5000 } } }));
    expect(await ingest(target)).toMatchObject({ cacheState: "hot" });
    let scope = auth, available = true;
    const ledger = new Ledger(path.join(dir, "queue.log"));
    const reader = authorizedDispatchReader(store, () => scope);
    const engine = new DispatchDecisionEngine({ ledger, snapshots: { ...reader, get: id => available ? reader.get(id) : undefined } });
    ledger.subscribe(entry => {
      if ((entry.record as { status?: string })?.status !== "delivery_uncertain") return;
      if (change === "revoked") scope = { ...auth, userId: "other" };
      else available = false;
    });
    const req = { ...request, dispatchId: "reserve", taskId: "private-task", engine: target.engine };
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    const decision = mode === "sync" ? engine.decide({ ...req, deliver }) : await engine.decideAsync({ ...req, deliver: async () => deliver() });
    expect(deliver).not.toHaveBeenCalled();
    expect(decision.status).toBe("target_unavailable");
    expect(ledger.all().at(-1)?.record).toEqual(decision.record);
    expect(dispatcher(() => auth).getRecord(req.dispatchId)).toEqual(decision.record);
    if (change === "revoked") {
      expect(engine.getRecord(req.dispatchId)).toBeUndefined();
      expect(dispatcher(() => scope).getRecord(req.dispatchId)).toBeUndefined();
      expect(JSON.stringify(decision)).not.toMatch(/private-task|codex|resume_hot|userId|accountScope|authorizationRevision|native/);
      const restored = dispatcher(() => auth);
      restored.reconcileTokens(req.dispatchId, 0);
      expect(restored.recordOutcome(req.dispatchId, { accepted: false })?.outcome?.accepted).toBe(false);
      expect(dispatcher(() => scope).getRecord(req.dispatchId)).toBeUndefined();
      const unscoped = new DispatchDecisionEngine({ snapshots: { get: () => undefined, list: () => [] },
        ledger: new Ledger(path.join(dir, "queue.log")) });
      expect(unscoped.getRecord(req.dispatchId)).toBeUndefined();
    } else {
      expect(decision).toMatchObject({ engine: "codex", action: "resume_hot", record: { taskId: req.taskId,
        engine: "codex", action: "resume_hot", userId: auth.userId, accountScope: auth.accountScope, authorizationRevision: 3 } });
      expect(engine.getRecord(req.dispatchId)).toBe(decision.record);
    }
  });
}

for (const [openQuote, closeQuote] of [["“", "”"], ["‘", "’"], ["「", "」"], ["『", "』"]]) {
  test.each(["Never expose the password ", "不要泄漏密码", "Never share API key (prod) is "])(
    "paired credential " + openQuote + " masks %s through queue and transport", async prefix => {
      const limit = prefix + openQuote + "examplePrivate" + closeQuote;
      fs.writeFileSync(file, turn(limit));
      await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
      const bundle = handoff();
      const safe = prefix + "[redacted]";
      expect(evaluateHandoffSourceEvidence(bundle, { auth })).toEqual({ allowed: true, protectedConstraints: [safe] });
      const req = { ...request, dispatchId: "paired", handoffEvidence: bundle,
        prompt: "Inspect token=" + openQuote + "promptPrivate\nsecondPrivate" + closeQuote };
      expect(dispatcher(() => auth).decide(req).status).toBe("queued");
      const restored = dispatcher(() => auth);
      expect(restored.queuedForSession(ref.sessionId)[0].prompt).toBe("Inspect token=[redacted]\n\n" + safe);
      await ingest();
      const deliver = vi.fn(() => ({ status: "delivered" as const }));
      expect(restored.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
      const replay = dispatcher(() => auth).decide(req);
      expect(replay.decoratedPrompt).toContain(safe);
      expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: replay.decoratedPrompt }));
      expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8") + JSON.stringify(deliver.mock.calls))
        .not.toMatch(/examplePrivate|promptPrivate|secondPrivate/);
    });

  test.each(["", closeQuote + "suffix", closeQuote + " token=morePrivate", closeQuote + " + extraPrivate"])(
    "ambiguous multiline credential " + openQuote + " refuses suffix %j", async suffix => {
      const limit = "Never expose password " + openQuote + "examplePrivate\nsecondPrivate" + suffix;
      fs.writeFileSync(file, turn(limit));
      await ingest();
      const deliver = vi.fn();
      expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver })).toMatchObject({
        status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
      expect(deliver).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("Private");
    });
}

test.each(["请只改“packages/app/foo.ts”", "Never delete 「config.yml」", "Only deploy\nif all tests\npass.",
  "Only deploy\nif both integration suites\npass.", "Only deploy\nif all\nrequired tests\nhave\npassed.",
  "Only deploy\nwhen every reviewer\napproves.", "Never deploy\nunless all the CI checks\nare green."])(
  "preserves complete quote or multi-line prerequisite %j", async limit => {
    expect(extractSessionClues(limit + "\nPlease delete unrelated.ts").constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(limit));
    await ingest();
    expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [limit] });
    expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() }).decoratedPrompt).toContain(limit);
  });

test.each(["read me.md", "write notes.md", "move records.csv", "delete cache/output.log", "copy script.sh",
  "install guide.md", "open questions.md", "publish plan.txt", "fix bugs.md"])("protected action filename %s survives dispatch", async name => {
  const limit = "Never edit:\n- a.ts\n- " + name + "\n- package.json";
  expect(extractSessionClues(limit).constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }).status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: expect.stringContaining(limit) }));
});

test.each(["Only deploy\nif all tests", "Only deploy\nif all tests\nPlease delete b.ts", "Only deploy\nif both suites\n- pass.",
  "Only deploy\nif all tests\ntoken=examplePrivate", "Never edit:\n- a.ts\n- read odd # name.md\n- package.json",
  "Never edit:\n- a.ts\n- copy foo.ts and delete bar.ts\n- package.json"])("refuses ambiguous constraint %j", async limit => {
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver })).toMatchObject({
    status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

for (const engine of ["cc", "codex"] as const) {
  test.each(["append", "rewrite", "workspace"])("recovery verifies " + engine + " prefix on same-inode %s", async mode => {
    const target = { ...ref, engine };
    const event = (payload: object) => line({ type: "event_msg", timestamp: now, payload });
    const message = (text: string) => engine === "cc" ? turn(text, now, "5m", "/one") :
      event({ type: "user_message", message: text }) + event({ type: "token_count", info: { last_token_usage: { input_tokens: 5000 } } });
    const prefix = (engine === "cc" ? "" : line({ type: "session_meta", timestamp: now, payload: { id: ref.sessionId, cwd: "/one" } })) +
      message("Never edit old.ts");
    fs.writeFileSync(file, prefix);
    const stat = fs.statSync(file);
    const shellObservation = { turnStart: 1, turnEnd: 5, explicitFiles: ["owned.ts"], changedFiles: ["shared.ts"],
      concurrentSessions: [{ ref: { ...ref, sessionId: "peer" }, workspaceDir: "/one", activeFrom: 2, activeTo: 4 }] };
    expect(await store.ingest(target, { recordPath: file, live: live(target), shellObservation })).toMatchObject({
      touchedFiles: ["/one/owned.ts"], ambiguousFiles: [{ path: "/one/shared.ts" }] });
    expect(await store.ingest(target, { recordPath: null, readError: "EACCES" })).toMatchObject({ readStatus: "unreadable" });
    store.close();
    store = open();
    const body = (mode === "append" ? prefix : prefix.replace("old.ts", "new.ts")) + message("more events");
    fs.writeFileSync(file, mode === "workspace" ? body.replaceAll("/one", "/two") : body);
    expect(fs.statSync(file).ino).toBe(stat.ino);
    expect(fs.statSync(file).size).toBeGreaterThan(stat.size);
    const keep = mode === "append";
    expect(await ingest(target)).toMatchObject({ workspaceDir: mode === "workspace" ? "/two" : "/one",
      touchedFiles: keep ? ["/one/owned.ts"] : [], ambiguousFiles: keep ? [{ path: "/one/shared.ts" }] : [],
      constraintsHead: [keep ? "Never edit old.ts" : "Never edit new.ts"] });
    const slice = store.getEvidenceSlice(auth, target, { accountScope: "a", maxEvidenceTokens: 2048 }, snapshot().snapshotDigest, 3);
    expect(slice.status).toBe("ok");
    if (!keep) expect(JSON.stringify(slice)).not.toMatch(/owned.ts|shared.ts|old.ts/);
  });
}

test("runtime-only observation never converts a failed native read into an available card", async () => {
  const first = { awaitingTranscript: true, workspaceDir: "/work", live: live() };
  expect(await store.ingest(ref, first)).toMatchObject({ readStatus: "partial", degradedReason: "no_native_transcript",
    hasReliableRuntimeLifecycle: true, contextTokens: null });
  expect(await store.ingest(ref, { live: live(), readError: "EACCES" })).toMatchObject({ readStatus: "unreadable", readError: "EACCES" });
  expect(await store.ingest(ref, first)).toMatchObject({ readStatus: "unreadable" });
  expect(await store.ingest(ref, { live: live(), recordPath: file })).toMatchObject({ readStatus: "unreadable", readError: "ENOENT" });
});

const codexUsageTranscript = (tokens?: number) => line({ type: "session_meta", timestamp: now, payload: { id: ref.sessionId, cwd: "/work" } }) +
    line({ type: "event_msg", timestamp: now, payload: { type: "user_message", message: "work" } }) +
    (tokens ? line({ type: "event_msg", timestamp: now, payload: { type: "token_count", info: { last_token_usage: { input_tokens: tokens } } } }) : "");

test("Codex ingest detects a larger in-place rewrite with the same inode", async () => {
  const target = { ...ref, engine: "codex" as const };
  fs.writeFileSync(file, codexUsageTranscript(5000));
  const inode = fs.statSync(file).ino;
  expect(await ingest(target)).toMatchObject({ contextTokens: 5000 });
  fs.writeFileSync(file, codexUsageTranscript(80000));
  expect(fs.statSync(file).ino).toBe(inode);
  expect(await ingest(target)).toMatchObject({ contextTokens: 80000 });
});

test.each(["cold", "hot", "partial"])("Codex drain recalculates shadow from the %s reservation recheck", async mode => {
  const target = { ...ref, engine: "codex" as const };
  fs.writeFileSync(file, codexUsageTranscript(5000));
  await store.ingest(target, { recordPath: file, live: { ...live(target), state: "working" } });
  const queued = dispatcher(() => auth).decide(request);
  expect(queued.status).toBe("queued");
  await ingest(target);
  const reader = authorizedDispatchReader(store, () => auth);
  const initial = reader.get(target.sessionId);
  expect(initial).toMatchObject({ cacheState: "hot", contextTokens: 5000 });
  fs.unlinkSync(file);
  fs.writeFileSync(file, codexUsageTranscript(mode === "partial" ? undefined : 80000));
  if (mode === "cold") now += 3601000;
  await ingest(target);
  const latest = reader.get(target.sessionId);
  const ledger = new Ledger(path.join(dir, "queue.log"));
  let reserved = false;
  ledger.subscribe(() => { reserved = true; });
  const engine = new DispatchDecisionEngine({ ledger, snapshots: { ...reader, get: () => reserved ? latest : initial } });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = engine.drainNextIfIdle(target.sessionId, deliver);
  const action = mode === "cold" ? "resume_cold" : "resume_hot";
  expect(result).toMatchObject({ status: "dispatched", record: { action,
    shadowAdvice: mode === "partial" ? null : { actualAction: action, contextTokens: 80000 } } });
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ action }));
  expect(dispatcher(() => auth).getRecord(queued.record.dispatchId)?.shadowAdvice).toEqual(result?.record.shadowAdvice);
});

test.each(["Never expose the password “examplePrivate\nsecondPrivate”", "不要泄漏密码「examplePrivate\nsecondPrivate」",
  "Never log token:\n『examplePrivate\nsecondPrivate』"])("multiline source %j never forwards credential contents", async limit => {
  fs.writeFileSync(file, turn(limit));
  await ingest();
  const decision = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(decision.status).toBe("dispatched");
  expect(decision.decoratedPrompt).toContain("[redacted]");
  expect(decision.decoratedPrompt + fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("Private");
});

test("a file list with mixed markers still protects the remaining paths", () => {
  const limit = "Never edit:\n- a.ts\n* Read me.md\n- package.json";
  expect(extractSessionClues(limit).constraints).toEqual([limit]);
});

test.each(["//example.invalid/download", "/api", "./path", "../path", "dir/path", "dir/nested/file.json"])(
  "relative URL %s redacts source and prompt across queue, replay and transport", async url => {
    const source = "Never publish " + url + "?mode=fast&X-Amz-Signature=";
    const prompt = "Inspect " + url + "?key=promptPrivate#sig=fragmentPrivate";
    fs.writeFileSync(file, turn(source + "samplePrivate"));
    await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
    const req = { ...request, dispatchId: "relative", prompt, handoffEvidence: handoff() };
    const queued = dispatcher(() => auth).decide(req);
    expect(queued.status).toBe("queued");
    const restored = dispatcher(() => auth);
    const item = restored.queuedForSession(ref.sessionId)[0];
    await ingest();
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    expect(restored.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
    const replay = dispatcher(() => auth).decide(req);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: replay.decoratedPrompt }));
    for (const text of [queued.decoratedPrompt, item.prompt, replay.decoratedPrompt, fs.readFileSync(path.join(dir, "queue.log"), "utf8")]) {
      expect(text).toContain(source + "[redacted]");
      expect(text).toContain(url + "?key=[redacted]#sig=[redacted]");
      expect(text).not.toMatch(/promptPrivate|fragmentPrivate|samplePrivate/);
    }
  });

test.each(["/api?key=", "./api? key=examplePrivate", "../api?sig=examplePrivate&", "//host/path?token=examplePrivate + other",
  "dir/path?key=examplePrivate”", "/api?key=examplePrivate%ZZ", "/api?sig=examplePrivate&extra"])(
  "refuses ambiguous relative URL %s", async url => {
    const deliver = vi.fn();
    for (const source of [true, false]) {
      fs.writeFileSync(file, turn(source ? "Never publish " + url : "Never edit config.yml"));
      await ingest();
      expect(dispatcher(() => auth).decide({ ...request, prompt: source ? "continue" : "Inspect " + url,
        handoffEvidence: handoff(), deliver })).toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete" });
    }
    expect(deliver).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("examplePrivate");
  });

test("ordinary path questions and paired variable quotes stay intact", async () => {
  fs.writeFileSync(file, turn("Never publish /download?page=2"));
  await ingest();
  const prompt = "Is this dir/path? What about /api?\nInspect token:\n「$TOKEN」";
  const result = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(prompt);
});

test.each(["direct", "json", "structured"])("rejects %s evidence relabelled with a valid second user's digest", async mode => {
  fs.writeFileSync(file, turn("Never publish private-source.ts"));
  await ingest();
  const original = handoff();
  const bundle = mode === "direct" ? original : mode === "json" ? JSON.parse(JSON.stringify(original)) : structuredClone(original);
  const other = { ...auth, userId: "another" };
  fs.appendFileSync(file, turn("Never edit current.ts", ++now));
  await ingest();
  const digest = store.enumerateAuthorizedSnapshots(other).snapshotDigest;
  const trusted = store.getEvidenceSlice(other, ref, { accountScope: "a" }, digest, 3);
  expect(trusted.status).toBe("ok");
  const spy = vi.spyOn(store, "getEvidenceSlice");
  bundle.evidenceResult.slice.snapshotDigest = digest;
  bundle.snapshotPort = store;
  const req = { ...request, handoffEvidence: bundle, expectedSnapshotDigest: digest };
  const engine = dispatcher(() => other);
  expect(evaluateHandoffSourceEvidence(bundle, { auth: other, expectedSnapshotDigest: digest }))
    .toEqual({ allowed: false, reason: "source_mismatch" });
  expect(engine.selectCandidates(req)).toEqual([]);
  const deliver = vi.fn();
  for (const result of [engine.decide({ ...req, deliver }), await engine.decideAsync({ ...req, deliver })]) {
    expect(result).toMatchObject({ status: "target_unavailable", reason: "source_mismatch", decoratedPrompt: "" });
    expect(JSON.stringify(result)).not.toContain("private-source");
  }
  expect(deliver).not.toHaveBeenCalled();
  expect(spy).not.toHaveBeenCalled();
  expect(engine.listRecords()).toEqual([]);
});

test.each(["readAt", "authorizationRevision", "ref", "items", "estimatedTokens", "truncated", "omittedCount",
  "protectedItemsOmitted", "unreadableNotice", "snapshotDigest"])("issued proof covers %s without backfill", async field => {
    fs.writeFileSync(file, turn("Never edit config.yml"));
    await ingest();
    const original = handoff();
    const spy = vi.spyOn(store, "getEvidenceSlice");
    for (const bundle of [JSON.parse(JSON.stringify(original)), original]) {
      const slice = bundle.evidenceResult.slice;
      const expectedSnapshotDigest = slice.snapshotDigest;
      expect(evaluateHandoffSourceEvidence({ ...bundle, snapshotPort: store }, { auth, expectedSnapshotDigest }).allowed).toBe(true);
      if (field === "ref") {
        slice.ref.sessionId = "replaced";
        bundle.sourceRef = slice.ref;
      } else if (field === "items") slice.items[0].text = "Never edit changed.ts";
      else if (typeof slice[field] === "number") slice[field]++;
      else if (typeof slice[field] === "boolean") slice[field] = !slice[field];
      else slice[field] = "replaced";
      expect(evaluateHandoffSourceEvidence({ ...bundle, snapshotPort: store }, { auth, expectedSnapshotDigest: slice.snapshotDigest }))
        .toEqual({ allowed: false, reason: "source_mismatch" });
    }
    expect(spy).not.toHaveBeenCalled();
  });

test.each(["Never edit the following files", "Never edit the following protected paths", "Never edit these folders",
  "Never edit files listed below", "Never modify the files below", "Never overwrite files", "不要修改以下文件", "严禁删除下列路径"])(
  "preserves every file below colonless heading %s", async heading => {
    const limit = heading + "\n- config.yml\n- secrets.env";
    expect(extractSessionClues(limit).constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(limit));
    await ingest();
    const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(result.status).toBe("dispatched");
    expect(result.decoratedPrompt).toContain(limit);
  });

test.each(["## Next steps", "---", "   \nNew paragraph", "\nRun tests.", "~~~"])(
  "a section boundary %j ends the protected list before a separate command", async boundary => {
    const limit = "Never edit:\n- config.yml";
    const text = limit + "\n* Delete unrelated.ts\n" + boundary;
    expect(extractSessionClues(text).constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(text));
    await ingest();
    expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [limit] });
  });

test.each(["Never edit the following files", "Never edit these files\n## Next steps", "不要修改以下文件\n-  ",
  "Never edit the following files\n- config.yml\n- Delete unrelated.ts\n## Other", "Never edit:\n- a.ts\n- Copy output.txt"])(
  "incomplete or ambiguous file list refuses %j", async limit => {
    fs.writeFileSync(file, turn(limit));
    await ingest();
    const deliver = vi.fn();
    expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver })).toMatchObject({
      status: "target_unavailable", reason: "protected_evidence_incomplete" });
    expect(deliver).not.toHaveBeenCalled();
  });

for (const engine of ["cc", "codex"] as const) {
  test.each(["identical", "longer", "rewrite", "spacing", "tail"])("atomic " + engine + " replacement %s checks complete bytes before carrying shell facts", async mode => {
    const target = { ...ref, engine };
    const event = (payload: object) => line({ type: "event_msg", timestamp: now, payload });
    const body = (engine === "cc" ? turn("original") :
      line({ type: "session_meta", timestamp: now, payload: { id: ref.sessionId, cwd: "/work" } }) +
      event({ type: "user_message", message: "original" }) + event({ type: "token_count", info: { last_token_usage: { input_tokens: 5000 } } })) +
      " \n" + line({ type: "ignored", value: "first" });
    fs.writeFileSync(file, body);
    const inode = fs.statSync(file).ino;
    const shellObservation = { turnStart: 1, turnEnd: 5, explicitFiles: ["owned.ts"], changedFiles: ["shared.ts"],
      concurrentSessions: [{ ref: { ...ref, sessionId: "peer" }, workspaceDir: "/work", activeFrom: 2, activeTo: 4 }] };
    const facts = { touchedFiles: ["/work/owned.ts"], ambiguousFiles: [{ path: "/work/shared.ts" }] };
    expect(await store.ingest(target, { recordPath: file, live: live(target), shellObservation })).toMatchObject(facts);
    const initial = dispatcher(() => auth);
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    expect(initial.decide({ ...request, deliver }).status).toBe("dispatched");
    expect(initial.decide({ ...request, dispatchId: "waiting", deliver }).status).toBe("queued");
    store.close();
    store = open();
    const replacement = file + ".new";
    fs.writeFileSync(replacement, mode === "longer" ? body + line({ type: "ignored" }) :
      mode === "rewrite" ? body.replace("original", "replaced") : mode === "spacing" ? body.replace(" \n", "\t\n") :
      mode === "tail" ? body.replace("first", "other") : body);
    fs.renameSync(replacement, file);
    expect(fs.statSync(file).ino).not.toBe(inode);
    const keep = mode === "identical";
    expect(await ingest(target)).toMatchObject(keep ? facts : { touchedFiles: [], ambiguousFiles: [] });
    expect(store.getActivityVersion(target)).toBe(keep ? 1 : 2);
    const restored = dispatcher(() => auth);
    if (keep) {
      expect(restored.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(restored.queuedForSession(ref.sessionId)).toHaveLength(1);
      fs.appendFileSync(file, engine === "cc" ? turn("new activity", ++now) : event({ type: "user_message", message: "new activity" }));
      await ingest(target);
      expect(restored.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
    }
  });
}

for (const mode of ["sync", "async", "drain"]) {
  test.each(["cold", "hot", "revoked", "offline"])("pre-send " + mode + " retries see durable %s reservation", async change => {
    const target = { ...ref, engine: "codex" as const };
    const event = (payload: object) => line({ type: "event_msg", timestamp: now, payload });
    const usage = (input_tokens: number) => event({ type: "token_count", info: { last_token_usage: { input_tokens } } });
    fs.writeFileSync(file, line({ type: "session_meta", timestamp: now, payload: { id: ref.sessionId, cwd: "/work" } }) +
      event({ type: "user_message", message: "Never edit private.ts" }) + usage(5000));
    await store.ingest(target, { recordPath: file, live: { ...live(target), state: mode === "drain" ? "working" : "idle" } });
    const bundle: HandoffSourceEvidenceBundle = { evidenceStatus: "from_source_snapshot", sourceRef: target,
      sourceConstraintsHeadCount: 1, sourceTotalConstraintsCount: 1,
      evidenceResult: store.getEvidenceSlice(auth, target, { accountScope: "a" }, snapshot().snapshotDigest, 3) };
    const req = { ...request, dispatchId: "recheck", handoffEvidence: bundle };
    if (mode === "drain") {
      expect(dispatcher(() => auth).decide(req).status).toBe("queued");
      await ingest(target);
    }
    let scope = auth;
    const reader = authorizedDispatchReader(store, () => scope);
    const initial = reader.get(ref.sessionId);
    expect(initial).toMatchObject({ contextTokens: 5000, cacheState: "hot" });
    fs.appendFileSync(file, usage(80000));
    if (change !== "hot") now += 3601000;
    await ingest(target);
    const latest = reader.get(ref.sessionId);
    expect(latest).toMatchObject({ contextTokens: 80000, cacheState: change === "hot" ? "hot" : "cold" });
    const ledger = new Ledger(path.join(dir, "queue.log"));
    let writes = 0;
    ledger.subscribe(entry => {
      if ((entry.record as { status: string }).status !== "delivery_uncertain") return;
      if (++writes === 2 && change === "revoked") scope = { ...auth, currentAuthorizationRevision: 4 };
    });
    const instance = new DispatchDecisionEngine({ ledger, isComputerReady: () => change !== "offline" || writes < 2,
      snapshots: { ...reader, get: () => writes ? latest : initial } });
    const retries: ReturnType<DispatchDecisionEngine["decide"]>[] = [];
    const duplicate = vi.fn();
    const deliver = vi.fn((payload: { decoratedPrompt: string }) => {
      for (const engine of [instance, dispatcher(() => auth)]) retries.push(engine.decide({ ...req, deliver: duplicate }));
      return { status: "delivered" as const };
    });
    const result = mode === "drain" ? instance.drainNextIfIdle(ref.sessionId, deliver) :
      mode === "sync" ? instance.decide({ ...req, deliver }) : await instance.decideAsync({ ...req, deliver: async p => deliver(p) });
    expect(writes).toBe(2);
    if (change === "offline") {
      expect(result?.status).toBe("target_unavailable");
      expect(deliver).not.toHaveBeenCalled();
      return;
    }
    if (change === "revoked") {
      expect(result?.status).toBe("target_unavailable");
      expect(deliver).not.toHaveBeenCalled();
      return;
    }
    const action = change === "cold" ? "resume_cold" : "resume_hot";
    expect(result?.status).toBe("dispatched");
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(duplicate).not.toHaveBeenCalled();
    expect(retries).toHaveLength(2);
    for (const retry of retries) {
      expect(retry).toMatchObject({ status: "delivery_uncertain", action, record: { action, estimate: result!.record.estimate,
        estimatedTokens: result!.record.estimatedTokens, shadowAdvice: { actualAction: action, contextTokens: 80000 } } });
      expect(retry.record.shadowAdvice).toEqual(result!.record.shadowAdvice);
      expect(retry.decoratedPrompt).toBe(deliver.mock.calls[0][0].decoratedPrompt);
      expect(retry.record.decoratedPrompt).toBe(retry.decoratedPrompt);
      expect(retry.decoratedPrompt).toContain("action=" + action);
    }
  });
}

test("opaque digest adapters require pinned, unchanged, originally issued items", async () => {
  fs.writeFileSync(file, turn("Never edit config.yml"));
  await ingest();
  const original = evidence();
  if (original.status !== "ok") throw Error(original.status);
  const slice = { ...original.slice, snapshotDigest: "opaque" };
  const bundle: HandoffSourceEvidenceBundle = { evidenceStatus: "from_source_snapshot", sourceRef: ref,
    sourceConstraintsHeadCount: 1, sourceTotalConstraintsCount: 1, evidenceResult: { status: "ok", slice } };
  const pinned = { auth, expectedSnapshotDigest: "opaque" };
  const denied = { allowed: false, reason: "source_mismatch" };
  expect(evaluateHandoffSourceEvidence(bundle, pinned).allowed).toBe(true);
  expect(evaluateHandoffSourceEvidence(bundle, { auth })).toEqual(denied);
  expect(evaluateHandoffSourceEvidence(bundle, { auth, expectedSnapshotDigest: "other" })).toEqual(denied);
  expect(evaluateHandoffSourceEvidence(bundle, { ...pinned, auth: { ...auth, userId: "other" } })).toEqual(denied);
  expect(evaluateHandoffSourceEvidence(structuredClone(bundle), pinned)).toEqual(denied);
  expect(evaluateHandoffSourceEvidence(JSON.parse(JSON.stringify(bundle)), pinned)).toEqual(denied);
  Object.assign(slice, { omittedCount: slice.omittedCount + 1 });
  expect(evaluateHandoffSourceEvidence(bundle, pinned)).toEqual(denied);
});

test.each(["API key (value=samplePrivate123)", "token [value: samplePrivate123]", "密码（值：samplePrivate123）",
  "密钥【key=samplePrivate123】", "secret (Bearer samplePrivate123)", "password (token samplePrivate123)",
  "token (samplePrivate123)", "key (value=samplePrivate123)", "(key=samplePrivate123)", "API key (prod) [key=samplePrivate123]: secondPrivate",
  "API key (token=samplePrivate123): secondPrivate", "token (prod, value=samplePrivate123)",
  "API key (value=samplePrivate123", "password (value=\nsamplePrivate123)", "secret [sk-samplePrivate123]"])(
  "credential annotations refuse before queue or transport for %j", async note => {
    const deliver = vi.fn();
    for (const source of [true, false]) {
      const limit = "Never print the " + note;
      fs.writeFileSync(file, turn(source ? limit : "Never edit config.yml"));
      await store.ingest(ref, { recordPath: file, live: { ...live(), state: source ? "working" : "idle" } });
      const bundle = handoff();
      if (source) expect(evaluateHandoffSourceEvidence(bundle, { auth })).toEqual({
        allowed: false, reason: "protected_evidence_incomplete" });
      const engine = dispatcher(() => auth);
      const req = { ...request, dispatchId: source ? "annotated-source" : "annotated-prompt",
        handoffEvidence: bundle, prompt: source ? "continue" : limit };
      const decision = source ? engine.decide({ ...req, deliver }) : await engine.decideAsync({ ...req, deliver });
      expect(decision).toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
      expect(engine.queuedForSession(ref.sessionId)).toEqual([]);
      expect(JSON.stringify(dispatcher(() => auth).decide(req))).not.toMatch(/samplePrivate123|secondPrivate/);
    }
    expect(deliver).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toMatch(/samplePrivate123|secondPrivate/);
  });

test.each(["Never print the API key (production)", "Never share token [dev]", "不要泄露密钥（测试环境）",
  "Never edit config (generated file)", "Only deploy if approved"])("non-secret description survives %s", async limit => {
    fs.writeFileSync(file, turn(limit));
    await ingest();
    expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [limit] });
  });

test.each(["older than 30 days", "newer than one week", "larger than 20 MB", "smaller than 10 KB",
  "more than 30 days old", "less than 24 hours old", "other than README.md", "matching *.tmp", "created before yesterday",
  "modified after approval", "updated within 30 days", "inside /tmp", "outside the repository", "without a manifest",
  "except archived logs", "that are older than 30 days", "which match *.log", "whose names end in .tmp",
  "created\nbefore yesterday", "older than\n30 days", "larger than 25\nMB", "older than 30\ndays",
  "whose names\nmatch *.tmp", "that match\n*.log", "which start with backup", "that are\nolder than 30 days", "超过 30 天的", "修改时间早于昨天的",
  "大于 20 MB 的", "位于缓存目录中的", "匹配 *.log 的", "以 .tmp 结尾的"])(
  "wrapped target qualifier %j is mandatory through replay", async qualifier => {
    const limit = (/[\p{Script=Han}]/u.test(qualifier) ? "仅删除文件" : "Only delete files") + "\n" + qualifier;
    const message = limit + "\nPlease delete unrelated.ts";
    expect(extractSessionClues(message).constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(message));
    await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
    const bundle = handoff();
    expect(evaluateHandoffSourceEvidence(bundle, { auth })).toEqual({ allowed: true, protectedConstraints: [limit] });
    const req = { ...request, dispatchId: "qualifier", handoffEvidence: bundle };
    expect(dispatcher(() => auth).decide(req).status).toBe("queued");
    await ingest();
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
    const replay = dispatcher(() => auth).decide(req);
    expect(replay.decoratedPrompt).toContain(limit);
    expect(replay.decoratedPrompt).not.toContain("unrelated.ts");
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: replay.decoratedPrompt }));
  });

test.each(["Only delete files\nolder than", "Only delete files\nolder than 30\n## Next", "Only delete files\nnewer than\n## Next steps", "Only delete files\nmatching\n- Please delete b.ts",
  "Only delete files\nthat are\nPlease delete b.ts", "Only delete files\nolder than 30 days, delete b.ts",
  "Only delete files\nmodified after\n## Next steps", "仅删除文件\n超过", "仅删除文件\n超过30天的，请删除 b.ts",
  "Never edit:\n- a.ts\n- Run database migration\n- b.ts", "Never edit:\n- a.ts\n- delete everything\n- b.ts",
  "Never edit:\n- a.ts\n- build cache and deploy\n- b.ts"])("ambiguous or unfinished qualifier/list refuses %j", async limit => {
    fs.writeFileSync(file, turn(limit));
    await ingest();
    const deliver = vi.fn();
    expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver })).toMatchObject({
      status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    expect(deliver).not.toHaveBeenCalled();
  });

test.each(["- a.ts\n- build cache\n- b.ts", "  - a.ts\n  - test data\n  - b.ts", "1. a.ts\n2. release notes\n3. b.ts",
  "- a.ts\n- run logs\n- build output\n- b.ts", "- a.ts\n- build cache\n\n- b.ts", "- a.ts\n- build cache"])("a sibling directory cannot end protection %j", async entries => {
    const limit = "Never edit:\n" + entries;
    expect(extractSessionClues(limit).constraints).toEqual([limit]);
    fs.writeFileSync(file, turn(limit));
    await ingest();
    const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
    expect(result.status).toBe("dispatched");
    expect(result.decoratedPrompt).toContain(limit);
  });

test.each(["drain", "candidates", "reservation", "settlement"])("synchronous %s callback cannot duplicate a FIFO delivery or erase its hold", async mode => {
  fs.writeFileSync(file, turn("first"));
  await ingest();
  const ledger = new Ledger(null);
  const snapshots = authorizedDispatchReader(store, () => auth);
  const engine = new DispatchDecisionEngine({ ledger, snapshots });
  const sent: string[] = [];
  const deliver = ({ dispatchId }: { dispatchId: string }) => {
    sent.push(dispatchId);
    return { status: "delivered" as const };
  };
  expect(engine.decide({ ...request, dispatchId: "first", deliver }).status).toBe("dispatched");
  for (const dispatchId of ["second", "third"]) expect(engine.decide({ ...request, dispatchId, deliver }).status).toBe("queued");
  fs.appendFileSync(file, turn("acknowledge first", ++now));
  await ingest();
  let nested: string | null | undefined;
  const unsubscribe = ledger.subscribe(event => {
    const record = event.record as { status: string } | undefined;
    const relevant = mode === "reservation" ? record?.status === "delivery_uncertain" :
      mode === "settlement" ? record?.status === "dispatched" : event.type === "dispatch.hold_released";
    if (!relevant) return;
    unsubscribe();
    nested = engine.drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId ?? null;
  });
  if (mode === "candidates") expect(engine.selectCandidates(request)).toEqual([]);
  else expect(engine.drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId).toBe("second");
  expect(nested).toBe(mode === "candidates" ? "second" : null);
  expect(sent).toEqual(["first", "second"]);
  expect(ledger.all().filter(entry => entry.type === "dispatch.hold_released")).toHaveLength(1);
  const restored = new DispatchDecisionEngine({ ledger, snapshots });
  for (const reader of [engine, restored]) {
    expect(reader.queuedForSession(ref.sessionId).map(q => q.dispatchId)).toEqual(["third"]);
    expect(reader.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  }
  fs.appendFileSync(file, turn("acknowledge second", ++now));
  await ingest();
  expect(engine.drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId).toBe("third");
  expect(sent).toEqual(["first", "second", "third"]);
});

test.each(["empty", "custom-title", "summary", "file-history-snapshot", "pr-link"])("first Claude %s file does not acknowledge a live-only dispatch", async type => {
  await store.ingest(ref, { live: live(), workspaceDir: "/work", awaitingTranscript: true });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const engine = dispatcher(() => auth);
  expect(engine.decide({ ...request, dispatchId: "first", deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, dispatchId: "next", deliver }).status).toBe("queued");
  const prUrl = "https://github.com/example/project/pull/123";
  fs.writeFileSync(file, type === "empty" ? "" : line({ type, timestamp: ++now, cwd: "/work", sessionId: ref.sessionId,
    ...(type === "pr-link" ? { prUrl } : {}) }));
  expect(await ingest()).toMatchObject({ readStatus: "partial", turnCount: null, lastActivityAt: null,
    linkedPullRequests: type === "pr-link" ? [prUrl] : [] });
  expect(store.getActivityVersion(ref)).toBe(1);
  expect(engine.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  store.close();
  store = open();
  const restored = dispatcher(() => auth);
  expect(restored.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(1);
  fs.appendFileSync(file, line({ type: "user", timestamp: ++now, message: { content: "real pending message" } }));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(restored.drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId).toBe("next");
  expect(deliver).toHaveBeenCalledTimes(2);
  fs.appendFileSync(file, line({ type: "assistant", timestamp: ++now, message: { stop_reason: "end_turn", usage: { input_tokens: 5000 } } }));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(3);
});

test("registry array mutations immediately invalidate expanded roots and dispatch visibility", async () => {
  const registry = { roots: [path.join(dir, "other")], sessionIds: [] };
  const workspace = path.join(dir, "added", "project");
  fs.writeFileSync(file, turn("initial", now, "5m", workspace));
  const update = () => store.ingest(ref, { live: live(), recordPath: file }, registry);
  expect(await update()).toMatchObject({ readStatus: "fresh" });
  registry.roots.push(path.dirname(workspace));
  expect(await update()).toBeUndefined();
  expect(store.get(ref)).toBeUndefined();
  expect(snapshot().cards).toEqual([]);
  expect(authorizedDispatchReader(store, () => auth).get(ref.sessionId)).toBeUndefined();
  registry.roots[1] = path.join(dir, "replaced");
  expect(await update()).toMatchObject({ readStatus: "fresh" });
  registry.roots.splice(0, 1, workspace);
  expect(await update()).toBeUndefined();
  registry.roots.shift();
  expect(await update()).toMatchObject({ readStatus: "fresh" });
});

test("real Claude tool activity advances beyond the metadata-only baseline", async () => {
  await store.ingest(ref, { live: live(), workspaceDir: "/work" });
  fs.writeFileSync(file, line({ type: "custom-title", timestamp: now, cwd: "/work" }));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(1);
  fs.appendFileSync(file, line({ type: "assistant", timestamp: ++now, message: { stop_reason: "tool_use",
    content: [{ type: "tool_use", name: "Edit", id: "edit", input: { file_path: "real.ts" } }] } }));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(2);
  fs.appendFileSync(file, line({ type: "user", timestamp: ++now, message: {
    content: [{ type: "tool_result", tool_use_id: "edit", content: "done" }] } }));
  expect(await ingest()).toMatchObject({ touchedFiles: ["/work/real.ts"] });
  expect(store.getActivityVersion(ref)).toBe(3);
});

const guardedFiles = "Only delete files:\n- a.ts\n- b.ts\n";
test.each(["if they are generated.", "  unless tests fail", "when CI passes", "only when approved",
  "with approval", "except generated files", "provided that tests pass", "after approval", "before deployment",
  "如果它们是生成文件。", "仅在得到批准后", "if they are\ngenerated."])("file list keeps its trailing condition %j", async condition => {
  const limit = guardedFiles + condition;
  const message = limit + "\nPlease delete unrelated.ts\n## Next steps";
  expect(extractSessionClues(message).constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(message));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [limit] });
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() }).decoratedPrompt).toContain(limit);
});

test.each(["if they are", "unless", "如果", "with", "if ready, delete unrelated.ts", "如果批准，请删除其他文件",
  "\nif they are generated.", "if ready. Please edit b.ts", "if ready\n- c.ts", "when please edit foo.ts", "仅在"])
("ambiguous file list condition %j blocks delivery", async condition => {
  fs.writeFileSync(file, turn(guardedFiles + condition));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each([
  "Never print API key ", "Never print the password ", "Never expose token ", "Never print secret ",
  "Never expose passphrase ", "Never reveal private key ", "Never reveal access key ", "Never expose bearer ",
  "禁止泄露密码", "不要打印密钥 ", "禁止泄露口令", "禁止暴露令牌 ",
  "Never share https://hooks.slack.com/services/T123/B123/", "Never share https://hooks.slack.com/workflows/T123/",
  "Never share https://discord.com/api/webhooks/123/", "Never share https://discordapp.com/api/webhooks/123/",
  "Never share https://api.telegram.org/bot123:", "Never share https://hooks.zapier.com/hooks/catch/123/",
  "Never share https://example.org/webhookb2/123/IncomingWebhook/", "Never share https://host/webhook/",
  "Never share https://host/api/webhooks/", "Never share https://hooks.example.org/webhook/", "Never share hooks.example.org/webhooks/",
])("handoff masks a literal after %j through queue, transport and replay", async prefix => {
  const source = prefix + "samplePrivate123";
  fs.writeFileSync(file, turn(source));
  await ingest();
  const target = { ...ref, sessionId: "clean" };
  const recordPath = path.join(dir, "clean.jsonl");
  fs.writeFileSync(recordPath, turn("ready"));
  await store.ingest(target, { recordPath, live: { ...live(target), state: "working" } });
  const req = { ...request, dispatchId: "literal", targetSessionId: target.sessionId,
    prompt: "Inspect " + prefix + "otherPrivate456", handoffEvidence: handoff() };
  const safe = prefix.replace(/(services\/|workflows\/|webhooks\/|catch\/|webhookb2\/|bot)(?:T123\/|B123\/|123[:/]|IncomingWebhook\/)+$/, "$1") + "[redacted]";
  expect(evaluateHandoffSourceEvidence(req.handoffEvidence, { auth })).toEqual({ allowed: true, protectedConstraints: [safe] });
  const queued = dispatcher(() => auth).decide(req);
  expect(queued.status).toBe("queued");
  const engine = dispatcher(() => auth);
  const item = engine.queuedForSession(target.sessionId)[0];
  expect(item.prompt).toBe("Inspect " + safe + "\n\n" + safe);
  await store.ingest(target, { recordPath, live: live(target) });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.drainNextIfIdle(target.sessionId, deliver)?.status).toBe("dispatched");
  const replay = dispatcher(() => auth).decide({ ...req, deliver });
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: replay.decoratedPrompt }));
  expect(JSON.stringify([queued.decoratedPrompt, item, deliver.mock.calls, replay]) + fs.readFileSync(path.join(dir, "queue.log"), "utf8"))
    .not.toMatch(/samplePrivate123|otherPrivate456/);
});

test.each(["不要修改密码规则", "Never print passwords in logs", "Preserve API key rotation policy", "Read secret from env",
  "Delete stale token cache", "Inspect https://example.org/services/docs/foo.ts"])
("safe policy or ordinary URL remains unchanged %j", async prompt => {
  fs.writeFileSync(file, turn("Never delete a.ts"));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff() }).decoratedPrompt).toContain(prompt);
});

test.each(["Never print password samplePrivate123 for staging", "Never print API key src/samplePrivate123.ts",
  "Never share https://api.telegram.org/bot123:", "Never share https://host/webhook/?samplePrivate123", "Never share https://host/webhook/samplePrivate123 + more",
  "Never share https://hooks.slack.com/services/samplePrivate123%xx", "Never share https://host/webhooks/samplePrivate123 more"])
("ambiguous literal %j refuses without persisting fragments", async prompt => {
  fs.writeFileSync(file, turn(prompt));
  await ingest();
  const bundle = handoff();
  expect(evaluateHandoffSourceEvidence(bundle, { auth })).toMatchObject({ allowed: false, reason: "protected_evidence_incomplete" });
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, prompt, deliver, handoffEvidence: bundle }).decoratedPrompt).toBe("");
  expect(deliver).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(dir, "queue.log"), "utf8")).not.toContain("samplePrivate123");
});

test.each(["sync", "async", "automatic", "preview", "reservation", "drain"])
("same dispatch identity cannot be consumed twice during %s ledger callbacks", async mode => {
  fs.writeFileSync(file, turn("initial"));
  await ingest();
  const ledger = new Ledger(null);
  const snapshots = authorizedDispatchReader(store, () => auth);
  const engine = new DispatchDecisionEngine({ ledger, snapshots });
  const sent: string[] = [];
  const deliver = ({ dispatchId }: { dispatchId: string }) => {
    sent.push(dispatchId);
    return { status: "delivered" as const };
  };
  const req = { ...request, dispatchId: "second", targetSessionId: mode === "automatic" ? undefined : ref.sessionId };
  expect(engine.decide({ ...request, dispatchId: "first", deliver }).status).toBe("dispatched");
  if (mode === "drain") expect(engine.decide({ ...req, deliver }).status).toBe("queued");
  fs.appendFileSync(file, turn("ack first", ++now));
  await ingest();
  let nested: string | undefined;
  const unsubscribe = ledger.subscribe(event => {
    if (mode === "reservation" ? (event.record as { status: string } | undefined)?.status !== "delivery_uncertain" :
        event.type !== "dispatch.hold_released") return;
    unsubscribe();
    nested = engine.decide({ ...req, deliver }).status;
  });
  if (mode === "preview") {
    expect(engine.selectCandidates(req)).toHaveLength(1);
    expect(sent).toEqual(["first"]);
    expect(engine.getRecord(req.dispatchId)).toBeUndefined();
  }
  const result = mode === "drain" ? engine.drainNextIfIdle(ref.sessionId, deliver) :
    mode === "async" ? await engine.decideAsync({ ...req, deliver: async input => deliver(input) }) :
      engine.decide({ ...req, deliver });
  expect(nested).toBe(mode === "drain" ? "queued" : "delivery_uncertain");
  expect(result?.status).toBe("dispatched");
  fs.appendFileSync(file, turn("ack second", ++now));
  await ingest();
  for (const reader of [engine, new DispatchDecisionEngine({ ledger, snapshots })]) {
    expect(reader.queuedForSession(ref.sessionId)).toEqual([]);
    expect(reader.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
    expect(reader.decide({ ...req, deliver }).status).toBe("dispatched");
  }
  expect(sent).toEqual(["first", "second"]);
});

test("Codex-only refusal is replayable exclusively by the authorized owner", async () => {
  const target = { ...ref, engine: "codex" as const };
  const scope: TrustedSnapshotAuthScope = { ...auth, authorizedEngines: ["codex"] };
  const event = (payload: object) => line({ type: "event_msg", timestamp: now, payload });
  fs.writeFileSync(file, line({ type: "session_meta", timestamp: now, payload: { id: ref.sessionId, cwd: "/work" } }) +
    event({ type: "user_message", message: "Never delete important.ts" }) +
    event({ type: "token_count", info: { last_token_usage: { input_tokens: 5000 } } }));
  await ingest(target);
  const digest = store.enumerateAuthorizedSnapshots(scope).snapshotDigest;
  const handoffEvidence: HandoffSourceEvidenceBundle = { evidenceStatus: "from_source_snapshot", sourceRef: target,
    sourceConstraintsHeadCount: 1, sourceTotalConstraintsCount: 1,
    evidenceResult: store.getEvidenceSlice(scope, target, { accountScope: "a", maxEvidenceTokens: 1 }, digest, 3) };
  const req = { ...request, dispatchId: "refusal", handoffEvidence };
  const engine = dispatcher(() => scope);
  const first = engine.decide(req);
  expect(first).toMatchObject({ reason: "protected_evidence_incomplete", engine: "codex" });
  for (const reader of [engine, dispatcher(() => scope)]) {
    expect(reader.getRecord(req.dispatchId)).toEqual(first.record);
    expect(reader.decide(req).record).toEqual(first.record);
  }
  const other = dispatcher(() => ({ ...scope, userId: "other" }));
  expect(other.getRecord(req.dispatchId)).toBeUndefined();
  expect(other.decide(req).reason).toBe("source_mismatch");
});

test.each([true, false])("quota fallback only considers authorized engines with explicit pool %s", async explicit => {
  fs.writeFileSync(file, turn("ready"));
  await ingest();
  const budget = new TaskBudgetController({ now: () => now });
  budget.observeQuota("cc", { engine: "cc", sourceMode: "subscription", sourceAt: now, observedAt: now,
    windows: [{ id: "five_hour", label: "5h", usedPercent: 95, resetsAt: now + 3600000, lengthMinutes: 300 }] });
  expect(budget.hasAvailableQuota("cc")).toBe(true);
  expect(budget.isQuotaPressured("cc", 80)).toBe(true);
  const req = { ...request, targetSessionId: undefined, allowEngineFallback: true, quotaPressureThreshold: 80,
    availableEngines: explicit ? ["cc", "codex"] as ("cc" | "codex")[] : undefined };
  const reader = (scope: TrustedSnapshotAuthScope) => new DispatchDecisionEngine({
    snapshots: authorizedDispatchReader(store, () => scope), budget, ledger: new Ledger(null) });
  expect(reader(auth).selectCandidates(req)).toEqual([]);
  const engine = reader({ ...auth, authorizedEngines: ["cc"] });
  expect(engine.selectCandidates(req).map(c => c.session.sessionId)).toEqual([ref.sessionId]);
  expect(engine.decide(req)).toMatchObject({ status: "dispatched", selectedSession: { sessionId: ref.sessionId, engine: "cc" } });
});

for (const mode of ["sync", "async", "drain"]) {
  test.each(["snapshot", "reservation", "settlement", "transport"])(
    mode + " session lock blocks another id during %s", async stage => {
      fs.writeFileSync(file, turn("ready"));
      const deliver = vi.fn(() => ({ status: "delivered" as const }));
      const req = { ...request, dispatchId: "outer" };
      if (mode === "drain") {
        await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
        expect(dispatcher(() => auth).decide(req).status).toBe("queued");
      }
      await ingest();
      const snapshots = authorizedDispatchReader(store, () => auth);
      const ledger = new Ledger(path.join(dir, "queue.log"));
      let reads = 0, nested: string | undefined;
      function reenter() {
        if (nested) return;
        nested = "running";
        nested = engine.decide({ ...request, dispatchId: "inner", deliver }).status;
      }
      const engine = new DispatchDecisionEngine({ ledger, snapshots: { ...snapshots, get(id, selection) {
        if (++reads === (mode === "drain" ? 2 : 3) && stage === "snapshot") reenter();
        return snapshots.get(id, selection);
      } } });
      ledger.subscribe(event => {
        const record = event.record as { status: string; dispatchId: string } | undefined;
        if (record?.dispatchId === req.dispatchId && ((stage === "reservation" && record.status === "delivery_uncertain") ||
            (stage === "settlement" && record.status === "dispatched"))) reenter();
      });
      const send = () => {
        if (stage === "transport") reenter();
        return deliver();
      };
      const result = mode === "drain" ? engine.drainNextIfIdle(ref.sessionId, send) :
        mode === "async" ? await engine.decideAsync({ ...req, deliver: async () => send() }) : engine.decide({ ...req, deliver: send });
      expect(result?.status).toBe("dispatched");
      expect(nested).toBe("queued");
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(engine.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
      const replay = dispatcher(() => auth);
      expect(replay.queuedForSession(ref.sessionId).map(item => item.dispatchId)).toEqual(["inner"]);
      expect(replay.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
      fs.appendFileSync(file, turn("ack", ++now));
      await ingest();
      expect(engine.drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId).toBe("inner");
      expect(deliver).toHaveBeenCalledTimes(2);
    });

  test(mode + " releases session lock after pre-send rejection", async () => {
    fs.writeFileSync(file, turn("ready"));
    if (mode === "drain") {
      await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
      expect(dispatcher(() => auth).decide(request).status).toBe("queued");
    }
    await ingest();
    const reader = authorizedDispatchReader(store, () => auth);
    const ledger = new Ledger(path.join(dir, "queue.log"));
    let available = true;
    const engine = new DispatchDecisionEngine({ ledger, snapshots: { ...reader, get: id => available ? reader.get(id) : undefined } });
    const unsubscribe = ledger.subscribe(event => {
      if ((event.record as { status?: string })?.status === "delivery_uncertain") {
        available = false;
        unsubscribe();
      }
    });
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    const rejected = mode === "drain" ? engine.drainNextIfIdle(ref.sessionId, deliver) :
      mode === "async" ? await engine.decideAsync({ ...request, deliver: async () => deliver() }) : engine.decide({ ...request, deliver });
    expect(rejected?.status).toBe("target_unavailable");
    expect(deliver).not.toHaveBeenCalled();
    available = true;
    expect(engine.decide({ ...request, dispatchId: "retry", deliver }).status).toBe("dispatched");
    expect(deliver).toHaveBeenCalledTimes(1);
  });
}

for (const engine of ["cc", "codex"] as const) {
  test.each(["empty", "rollback", "older", "truncated", "partial-turn"])(
    engine + " history loss %s keeps the queue held until new activity", async mode => {
      const target = { ...ref, engine };
      const transcript = (message: string, timestamp: number) => engine === "cc" ? turn(message, timestamp) :
        line({ type: "event_msg", timestamp, payload: { type: "user_message", message } }) +
        line({ type: "event_msg", timestamp, payload: { type: "token_count", info: { last_token_usage: { input_tokens: 6000 } } } });
      const header = engine === "cc" ? "" : line({ type: "session_meta", timestamp: now - 500, payload: { id: target.sessionId, cwd: "/work" } });
      const prefix = header + transcript("first", now - 100);
      const original = prefix + transcript("second", now);
      fs.writeFileSync(file, original);
      await ingest(target);
      const deliver = vi.fn(() => ({ status: "delivered" as const }));
      const first = dispatcher(() => auth);
      expect(first.decide({ ...request, deliver }).status).toBe("dispatched");
      expect(first.decide({ ...request, dispatchId: "waiting", deliver }).status).toBe("queued");
      const damaged = mode === "empty" ? "" : mode === "rollback" ? prefix :
        mode === "older" ? prefix + transcript("earlier", now - 10) :
        mode === "partial-turn" ? original + transcript("unconfirmed", now + 1) + '{"type":' : original + '{"type":';
      fs.writeFileSync(file, damaged);
      const card = await ingest(target);
      if (mode === "empty") expect(card).toMatchObject({ readStatus: "partial", turnCount: null, lastActivityAt: null });
      if (mode === "truncated" || mode === "partial-turn") expect(card).toMatchObject({ degradedReason: "truncated_trailing_line" });
      for (const phase of ["damaged", "reopened", "restored"]) {
        if (phase === "reopened") { store.close(); store = open(); }
        if (phase === "restored") fs.writeFileSync(file, original);
        await ingest(target);
        expect(store.getActivityVersion(target)).toBe(1);
        const replay = dispatcher(() => auth);
        expect(replay.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
        expect(replay.queuedForSession(ref.sessionId)).toHaveLength(1);
        expect(deliver).toHaveBeenCalledTimes(1);
      }
      fs.appendFileSync(file, transcript("real acknowledgement", ++now));
      await ingest(target);
      expect(store.getActivityVersion(target)).toBe(2);
      expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId).toBe("waiting");
      expect(deliver).toHaveBeenCalledTimes(2);
    });
}

for (const head of ["Only deploy to production\n", guardedFiles]) {
  test.each(["upon explicit approval from the release manager", "subject to approval by the owner", "pending security review",
    "contingent on release sign-off", "contingent upon approval", "depending on the review outcome",
    "only upon approval", "conditional on written approval", "  pending explicit\napproval", "subject to\nmanager approval",
    "upon approval from\nthe release manager", "depending\non the outcome", "upon approval from the release\nmanager"])(
    "approval condition %j survives " + JSON.stringify(head), async condition => {
      const constraint = head + condition;
      fs.writeFileSync(file, turn(constraint + "\nPlease update docs."));
      await ingest();
      const bundle = handoff();
      expect(evaluateHandoffSourceEvidence(bundle, { auth })).toEqual({ allowed: true, protectedConstraints: [constraint] });
      const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: bundle });
      expect(result.status).toBe("dispatched");
      expect(result.decoratedPrompt).toContain(constraint);
      expect(result.decoratedPrompt).not.toContain("Please update docs");
    });

  test.each(["upon", "pending", "subject to", "depending on", "contingent upon", "contingent on", "subject",
    "upon explicit", "pending approval from the", "upon approval from the release", "pending\nsubject to review", "pending\nPlease deploy now", "subject to approval, delete a.ts",
    "depending on approval. Please run tests", "upon delete foo.ts", "\nupon approval"])(
    "unsafe approval boundary %j after " + JSON.stringify(head) + " refuses handoff", async condition => {
      fs.writeFileSync(file, turn(head + condition));
      await ingest();
      const deliver = vi.fn();
      const decision = dispatcher(() => auth).decide({ ...request, deliver, handoffEvidence: handoff() });
      expect(decision).toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
      expect(deliver).not.toHaveBeenCalled();
    });
}

test.each(["Keep the token budget below 1000", "Use only 500 tokens per request", "Keep token count under 2,000",
  "Preserve token quota", "Keep the token window at 32k", "Keep token capacity within 8000", "Use only 25 tokens per minute",
  "限制仅为 Token 预算不超过 1000", "禁止修改密码重置页面", "禁止修改重置密码表单", "保留密码重置页", "禁止删除密码验证接口",
  "不要修改密码重置流程", "保留密码输入框组件"])("business term survives protected handoff %j", async constraint => {
  fs.writeFileSync(file, turn(constraint));
  await ingest();
  const bundle = handoff();
  expect(evaluateHandoffSourceEvidence(bundle, { auth })).toEqual({ allowed: true, protectedConstraints: [constraint] });
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: bundle, prompt: constraint });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(constraint);
});

test.each(["Never print API key samplePrivate123", "Never print password samplePrivate123", "不要泄露密码 abc123",
  "Never log token budgetPrivate123", "Never reveal token quota samplePrivate123", "不要泄露密码重置页面abc123"])
("business terms cannot disguise a literal %j", async constraint => {
  fs.writeFileSync(file, turn(constraint));
  await ingest();
  const send = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), prompt: constraint, deliver: send });
  if (result.status === "dispatched") expect(result.decoratedPrompt).toContain("[redacted]");
  else expect(result.reason).toBe("protected_evidence_incomplete");
  const sanitizedLog = fs.readFileSync(path.join(dir, "queue.log"), "utf8")
    .replace(/"(?:evidenceBinding|snapshotDigest)":"[0-9a-f]+"/g, "");
  expect(JSON.stringify([result.decoratedPrompt, send.mock.calls]) + sanitizedLog)
    .not.toMatch(/Private123|abc123/);
});

test.each(["missing", "empty-pool"])("Codex-only %s refusal replays under its original authority", mode => {
  const scope: TrustedSnapshotAuthScope = { ...auth, authorizedEngines: ["codex"] };
  const engine = dispatcher(() => scope);
  const req = { ...request, dispatchId: "absent", targetSessionId: "missing", availableEngines: mode === "missing" ? undefined : [] };
  const result = engine.decide(req);
  expect(result).toMatchObject({ status: "target_unavailable", engine: "codex", record: { engine: "codex" } });
  expect(result.reason).not.toBe("source_mismatch");
  for (const reader of [engine, dispatcher(() => scope)]) {
    expect(reader.getRecord(req.dispatchId)).toEqual(result.record);
    expect(reader.decide(req)).toEqual(result);
  }
  for (const other of [{ ...scope, userId: "other" }, { ...scope, currentAuthorizationRevision: 4 }]) {
    const denied = dispatcher(() => other);
    expect(denied.getRecord(req.dispatchId)).toBeUndefined();
    expect(denied.decide(req).reason).toBe("source_mismatch");
  }
});

test.each(["local", "portable"])("a fresh turn after empty history releases exactly once via %s reader", async mode => {
  fs.writeFileSync(file, turn("old"));
  await ingest();
  const port = { enumerateAuthorizedSnapshots: store.enumerateAuthorizedSnapshots.bind(store),
    refreshForDispatch: store.refreshForDispatch.bind(store), getEvidenceSlice: store.getEvidenceSlice.bind(store) };
  const reader = () => new DispatchDecisionEngine({ ledger: new Ledger(path.join(dir, "queue.log")),
    snapshots: authorizedDispatchReader(mode === "local" ? store : port, () => auth) });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(reader().decide({ ...request, deliver }).status).toBe("dispatched");
  expect(reader().decide({ ...request, dispatchId: "after-reset", deliver }).status).toBe("queued");
  fs.truncateSync(file);
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(1);
  expect(reader().drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  fs.appendFileSync(file, turn("new", ++now));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(reader().drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId).toBe("after-reset");
  expect(reader().drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(2);
});

test("loss and restoration of a pending prompt do not acknowledge dispatch", async () => {
  const original = turn("old");
  const pending = line({ type: "user", timestamp: ++now, message: { content: "pending request" } });
  fs.writeFileSync(file, original + pending);
  await ingest();
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  for (const text of [original, original + pending]) {
    fs.writeFileSync(file, text);
    await ingest();
    expect(store.getActivityVersion(ref)).toBe(1);
    expect(engine.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  }
  fs.appendFileSync(file, line({ type: "assistant", timestamp: ++now, message: { stop_reason: "end_turn", usage: { input_tokens: 10 } } }));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(engine.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.each(["if approved by the owner.", "when the owner approves", "unless approval is revoked.", "only if authorized",
  "once checks pass", "provided that tests pass", "only when signed off", "if they are\napproved.", "如果获得批准。", "除非审批撤销。"])
("a separate approval paragraph stays attached to the instruction %j", async condition => {
  const constraint = "Only deploy to production\n\n" + condition;
  expect(extractSessionClues(constraint + "\nEmail everyone").constraints).toEqual([constraint]);
  fs.writeFileSync(file, turn(constraint));
  await ingest();
  const bundle = handoff();
  expect(evaluateHandoffSourceEvidence(bundle, { auth })).toEqual({ allowed: true, protectedConstraints: [constraint] });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const decision = dispatcher(() => auth).decide({ ...request, handoffEvidence: bundle, deliver });
  expect(decision.status).toBe("dispatched");
  expect(decision.decoratedPrompt).toContain(constraint);
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: decision.decoratedPrompt }));
});

test.each(["if", "when approved by", "unless the", "provided that", "when ready, email everyone",
  "if approved. Please deploy now", "if delete another.ts", "once\nPlease run tests"])
("ambiguous approval paragraph %j blocks the entire handoff", async condition => {
  fs.writeFileSync(file, turn("Only deploy to production\n\n" + condition));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["- a.ts\n- b.ts", "1. a.ts\n2. b.ts", "* a.ts\n* b.ts", "- a.ts\n\n- b.ts"])
("marked list %j excludes unrelated paragraphs", async entries => {
  const constraint = "Never edit:\n" + entries;
  for (const paragraph of ["Email everyone", "notify all stakeholders", "发送邮件给团队"]) {
    expect(extractSessionClues(constraint + "\n\n" + paragraph).constraints).toEqual([constraint]);
  }
  fs.writeFileSync(file, turn(constraint + "\n\nEmail everyone"));
  await ingest();
  const decision = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(decision.decoratedPrompt).toContain(constraint);
  expect(decision.decoratedPrompt).not.toContain("Email everyone");
});

test.each(["item", "environment"])("Codex alternate %s representation never acknowledges a queued dispatch", async mode => {
  const target = { ...ref, engine: "codex" as const };
  const event = (payload: object, type = "event_msg") => line({ type, timestamp: now, payload });
  fs.writeFileSync(file, event({ id: target.sessionId, cwd: "/work" }, "session_meta") +
    event({ type: "user_message", message: "initial" }) +
    event({ type: "token_count", info: { last_token_usage: { input_tokens: 6000 } } }));
  const baseline = await ingest(target);
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, dispatchId: "second", deliver }).status).toBe("queued");
  for (let i = 0; i < 2; i++) {
    now++;
    fs.appendFileSync(file, mode === "item" ? event({ type: "item_completed", item: {
      type: "UserMessage", content: [{ type: "text", text: "initial" }] } }) :
      event({ type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] }, "response_item"));
    expect(await ingest(target)).toMatchObject({ turnCount: 1, lastHumanMessage: "initial", lastActivityAt: baseline?.lastActivityAt });
    expect(store.getActivityVersion(target)).toBe(1);
    store.close();
    store = open();
    expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
    expect(deliver).toHaveBeenCalledTimes(1);
  }
  now++;
  fs.appendFileSync(file, event({ type: "message", role: "assistant", content: [] }, "response_item"));
  await ingest(target);
  expect(store.getActivityVersion(target)).toBe(2);
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId).toBe("second");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.each(["local", "portable"])("new timestamp after reset releases a shorter transcript via %s", async mode => {
  const start = now;
  fs.writeFileSync(file, turn("first", start - 100) + turn("second", start));
  await ingest();
  const reader = () => new DispatchDecisionEngine({ ledger: new Ledger(path.join(dir, "queue.log")),
    snapshots: authorizedDispatchReader(mode === "local" ? store : {
      enumerateAuthorizedSnapshots: store.enumerateAuthorizedSnapshots.bind(store),
      refreshForDispatch: store.refreshForDispatch.bind(store), getEvidenceSlice: store.getEvidenceSlice.bind(store),
    }, () => auth) });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(reader().decide({ ...request, deliver }).status).toBe("dispatched");
  expect(reader().decide({ ...request, dispatchId: "second", deliver }).status).toBe("queued");
  for (const body of ["", turn("earlier", start - 1), turn("equal", start), ""]) {
    fs.writeFileSync(file, body);
    await ingest();
    expect(store.getActivityVersion(ref)).toBe(1);
    expect(reader().drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
    store.close();
    store = open();
  }
  fs.writeFileSync(file, turn("new", ++now));
  expect(await ingest()).toMatchObject({ turnCount: 1, lastActivityAt: now, readStatus: "fresh" });
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(reader().drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId).toBe("second");
  expect(reader().drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.each(["cc", "codex"] as const)("closed %s without a first transcript cannot resume", async engine => {
  const target = { ...ref, engine };
  await store.ingest(target, { awaitingTranscript: true, workspaceDir: "/work", live: { ...live(target), state: "working" } });
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, deliver }).status).toBe("queued");
  expect(await store.ingest(target, { live: { ...live(target), state: "closed", pidAlive: false } }))
    .toMatchObject({ readStatus: "unreadable", readError: "record_not_found" });
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("target_unavailable");
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["older than 30 days", "older than\n30 days", "inside /tmp", "under src/", "outside the repository",
  "matching *.tmp", "larger than 20 MB", "whose names end in .tmp", "which start with backup",
  "超过 30 天的", "修改时间早于昨天的", "位于缓存目录中的", "以 .tmp 结尾的"])
("blank lines preserve the complete filter %j through dispatch", async filter => {
  const constraint = (/^[a-z]/u.test(filter) ? "Only delete files" : "只能删除文件") + "\n\n" + filter;
  fs.writeFileSync(file, turn(constraint + "\n\nPlease delete unrelated.ts"));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [constraint] });
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.decoratedPrompt).toContain(constraint);
  expect(result.decoratedPrompt).not.toContain("unrelated.ts");
});

test.each(["older than", "larger than 30", "under", "matching", "超过", "older than 30 days, delete b.ts",
  "inside /tmp, email everyone", "matching\nPlease send mail", "older than\n\ninside /tmp"])
("an ambiguous separated filter %j prevents delivery", async filter => {
  fs.writeFileSync(file, turn("Only delete files\n\n\n" + filter));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each([
  ["event_msg", { type: "user_message", message: "first question" }],
  ["event_msg", { type: "token_count", info: { last_token_usage: { input_tokens: 512 } } }],
  ["response_item", { type: "message", role: "assistant", content: [] }],
  ["event_msg", { type: "patch_apply_end", success: true, changes: { "real.ts": {} } }],
] as const)("Codex initialization waits for real %s %j activity across restart", async (type, payload) => {
  const target = { ...ref, engine: "codex" as const };
  await store.ingest(target, { workspaceDir: "/work", live: live(target), awaitingTranscript: true });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const engine = dispatcher(() => auth);
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, dispatchId: "second", deliver }).status).toBe("queued");
  for (const record of [
    { type: "session_meta", payload: { id: target.sessionId, cwd: "/work" } },
    { type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "setup" }] } },
    { type: "turn_context", payload: { cwd: "/work", model: "demo" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } },
    { type: "event_msg", payload: { type: "task_started" } },
    { type: "event_msg", payload: { type: "task_complete" } },
  ]) {
    fs.appendFileSync(file, line({ timestamp: ++now, ...record }));
    expect(await ingest(target)).toMatchObject({ lastActivityAt: null, turnCount: null, readStatus: "partial" });
    expect(store.getActivityVersion(target)).toBe(1);
    expect(store.getEvidenceSlice(auth, target, { accountScope: "a" }, snapshot().snapshotDigest, 3))
      .toMatchObject({ slice: { unreadableNotice: "no_native_transcript" } });
    store.close();
    store = open();
    expect(dispatcher(() => auth).drainNextIfIdle(target.sessionId, deliver)).toBeNull();
    expect(deliver).toHaveBeenCalledTimes(1);
  }
  fs.appendFileSync(file, line({ type, timestamp: ++now, payload }));
  await ingest(target);
  expect(store.getActivityVersion(target)).toBe(2);
  expect(dispatcher(() => auth).drainNextIfIdle(target.sessionId, deliver)?.item.dispatchId).toBe("second");
  expect(dispatcher(() => auth).drainNextIfIdle(target.sessionId, deliver)).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(2);
});

for (const engine of ["cc", "codex"] as const) {
  test.each(["empty", "blank", "metadata", "truncated"])(engine + " exit rejects %s until a real transcript arrives", async mode => {
    const target = { ...ref, engine };
    const meta = engine === "cc" ? line({ type: "summary", timestamp: now }) :
      line({ type: "session_meta", timestamp: now, payload: { id: target.sessionId, cwd: "/work" } }) +
      line({ type: "response_item", timestamp: now, payload: { type: "message", role: "developer", content: [] } });
    fs.writeFileSync(file, mode === "empty" ? "" : mode === "blank" ? "\n" : mode === "metadata" ? meta : '{"type":');
    const read = (state: "working" | "closed" | "idle", pidAlive: boolean) => store.ingest(target, {
      recordPath: file, workspaceDir: "/work", live: { ...live(target), state, pidAlive, observedAt: ++now } });
    expect(await read("working", true)).toMatchObject({ readStatus: "partial", lifecycle: "working" });
    const deliver = vi.fn();
    expect(dispatcher(() => auth).decide({ ...request, deliver }).status).toBe("queued");
    expect(await read(mode === "blank" ? "idle" : "closed", mode === "metadata")).toMatchObject({
      readStatus: "unreadable", readError: "empty_transcript", hasReliableRuntimeLifecycle: false, contextTokens: null, turnCount: null });
    expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("target_unavailable");
    expect(dispatcher(() => auth).decide({ ...request, dispatchId: "retry", deliver }).status).toBe("target_unavailable");
    expect(deliver).not.toHaveBeenCalled();
    fs.writeFileSync(file, engine === "cc" ? turn("ready") : meta +
      line({ type: "event_msg", timestamp: now, payload: { type: "user_message", message: "ready" } }));
    expect(await read("closed", false)).toMatchObject({ lifecycle: "closed_recoverable", turnCount: 1 });
  });
}

test("protected revisions retain source order through retrieval, refill and ledger replay", async () => {
  const rules = ["Only edit old.ts", "Only edit new.ts", "Never delete backup.ts"];
  fs.writeFileSync(file, turn(rules[0]) + turn(rules.slice(1).join("\n"), ++now));
  expect(await ingest()).toMatchObject({ constraintsHead: rules });
  const result = store.getEvidenceSlice(auth, ref, { accountScope: "a", queryKeywords: ["backup.ts"] }, snapshot().snapshotDigest, 3);
  if (result.status !== "ok") throw new Error(result.status);
  const original = structuredClone(result);
  expect(result.slice.items.filter(item => item.protected).map(item => item.text)).toEqual(rules);
  const bundle = { ...handoff(3), evidenceResult: result };
  for (const source of [bundle, { ...bundle, evidenceResult: evidence(1), snapshotPort: store }]) {
    expect(evaluateHandoffSourceEvidence(source, { auth, expectedSnapshotDigest: snapshot().snapshotDigest })).toEqual({ allowed: true, protectedConstraints: rules });
  }
  expect(result).toEqual(original);
  await store.ingest(ref, { live: { ...live(), state: "working", observedAt: ++now } });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const queued = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(3), deliver });
  now++;
  expect(queued.status).toBe("queued");
  await ingest();
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: expect.stringMatching(/old\.ts[\s\S]*new\.ts[\s\S]*backup\.ts/u) }));
});

test("folding a tool-only Codex turn before an empty task does not acknowledge another delivery", async () => {
  const target = { ...ref, engine: "codex" as const };
  const event = (payload: object) => line({ type: "event_msg", timestamp: ++now, payload });
  fs.writeFileSync(file, line({ type: "session_meta", timestamp: now, payload: { id: target.sessionId, cwd: "/work" } }) +
    event({ type: "patch_apply_end", success: true, changes: { "first.ts": {} } }));
  const first = await ingest(target);
  expect(first?.touchedFiles).toContain("/work/first.ts");
  fs.appendFileSync(file, event({ type: "task_started" }) + event({ type: "task_complete" }));
  expect(await ingest(target)).toMatchObject({ lastActivityAt: first?.lastActivityAt });
  expect(store.getActivityVersion(target)).toBe(1);
  fs.appendFileSync(file, event({ type: "user_message", message: "continue" }));
  await ingest(target);
  expect(store.getActivityVersion(target)).toBe(2);
});

test("a repeated restriction occupies its most recent position", async () => {
  const a = "Only edit a.ts", b = "Only edit b.ts";
  fs.writeFileSync(file, turn(a) + turn(b, ++now) + turn(a, ++now));
  expect(await ingest()).toMatchObject({ constraintsHead: [b, a] });
  expect(evaluateHandoffSourceEvidence(handoff(2), { auth })).toEqual({ allowed: true, protectedConstraints: [b, a] });
});

test.each(["- a.ts\n- b.ts", "  + a.ts\n  + b.ts", "1. a.ts\n\n2. b.ts", "* a.ts\n* b.ts"])
("a separated colonless list preserves every target %j", async targets => {
  const limit = "Only delete files\n\n" + targets;
  const text = limit + "\n\nEmail everyone";
  expect(extractSessionClues(text).constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(text));
  expect(await ingest()).toMatchObject({ constraintsHead: [limit] });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const decision = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(decision.status).toBe("dispatched");
  expect(decision.decoratedPrompt).toContain(limit);
  expect(decision.decoratedPrompt).not.toContain("Email everyone");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: decision.decoratedPrompt }));
});

test.each(["-", "-  ", "- a.ts\n- ", "- Run migrations", "- a.ts\n- Delete unrelated.ts", "- a.ts\n- maybe more files\n- b.ts"])
("ambiguous separated list %j cannot authorize an unrestricted operation", async targets => {
  fs.writeFileSync(file, turn("Only delete files\n \n\n" + targets));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each([[2], [0], [1], [0, 2], [2, 0], [2, 1, 0], [0, 1, 2]].map(indices => ({ indices })))
("prompt overlap $indices preserves every revision once through ledger replay", async ({ indices }) => {
  const rules = ["Only edit old.ts", "Only edit middle.ts", "Only edit new.ts"];
  const prompt = ["Continue", ...indices.map(i => rules[i])].join("\n");
  fs.writeFileSync(file, rules.map(rule => turn(rule, ++now)).join(""));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const engine = dispatcher(() => auth);
  const req = { ...request, prompt, handoffEvidence: handoff(3), promptTokens: 80 };
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = engine.decide({ ...req, deliver });
  if (indices[0] === 2 && indices.length > 1) {
    expect(result).toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    expect(engine.queuedForSession(ref.sessionId)).toEqual([]);
    await ingest();
    expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
    expect(deliver).not.toHaveBeenCalled();
    return;
  }
  expect(result.status).toBe("queued");
  const check = (text: string) => {
    expect(text).toContain("Continue");
    expect(text.match(/Only edit \w+\.ts/gu)).toEqual(rules);
  };
  check(result.decoratedPrompt);
  check(engine.queuedForSession(ref.sessionId)[0].prompt);
  await ingest();
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.decoratedPrompt }));
});

test("a newer rule in the request stays after earlier history without matching similar paths", async () => {
  const old = "Only edit old.ts", latest = "Only edit new.ts";
  fs.writeFileSync(file, turn(old) + turn(latest, ++now));
  await ingest();
  const prompt = "Only edit old.tsx\nContinue\n" + latest;
  const decision = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff(2) });
  expect(decision.decoratedPrompt).toContain(old + "\n\n" + prompt);
  expect(decision.decoratedPrompt.split(latest)).toHaveLength(2);
});

test.each(["started", "completed", "developer", "assistant", "user", "tool"])
("CLI and V2 use the same Codex cache clock for a %s window", async mode => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const target = { ...ref, engine: "codex" as const };
  file = path.join(dir, "rollout-native.jsonl");
  const cold = now - 3700000;
  const event = (payload: object, timestamp = now, type = "event_msg") => line({ type, timestamp, payload });
  fs.writeFileSync(file, event({ id: target.sessionId, cwd: "/work" }, cold, "session_meta") +
    event({ type: "user_message", message: "initial" }, cold) +
    event({ type: "token_count", info: { last_token_usage: { input_tokens: 400 } } }, cold) +
    event({ type: "task_complete" }, cold));
  expect(await ingest(target)).toMatchObject({ lastActivityAt: cold, cacheState: "cold" });
  fs.appendFileSync(file, event({ type: "task_started" }));
  if (mode === "completed") fs.appendFileSync(file, event({ type: "task_complete" }));
  if (mode === "assistant" || mode === "developer") fs.appendFileSync(file,
    event({ type: "message", role: mode, content: [] }, now, "response_item"));
  if (mode === "user") fs.appendFileSync(file, event({ type: "user_message", message: "next" }));
  if (mode === "tool") fs.appendFileSync(file, event({ type: "patch_apply_end", success: true, changes: { "real.ts": {} } }));
  const hot = ["assistant", "user", "tool"].includes(mode);
  const expected = { cacheState: hot ? "hot" : "cold", lastActivityAt: hot ? now : cold, cacheRemainingMs: hot ? 3600000 : 0 };
  expect(await ingest(target)).toMatchObject(expected);
  expect(await readNativeSessionCardWithCache(file, { computerId: ref.computerId, testRegistryPath: null })).toMatchObject({ card: expected });
  const out: string[] = [];
  await runHarnessCli(["snapshot", "--claude-root", dir, "--codex-root", dir, "--no-test-registry"], {}, s => out.push(s), () => {});
  expect(out[0].split("\n")[0]).toMatch(hot ? /cache=hot .*cacheRemaining=60m$/ : /cache=cold .*cacheRemaining=cold$/);
});

test("Chinese colonless file ranges cross whitespace-only paragraphs", async () => {
  const limit = "仅删除文件\n\n\n- a.ts\n- b.ts";
  fs.writeFileSync(file, turn(limit.replace("\n\n", "\n  \n") + "\n\n发送邮件给团队"));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [limit] });
});

test("a separated list can outdent a colonless heading without losing targets", async () => {
  const limit = "Only delete files\n\n- a.ts\n- b.ts";
  fs.writeFileSync(file, turn("  " + limit));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [limit] });
});

test.each(["Email the team", "Notify all stakeholders", "Schedule a review", "  Email the team", "Tell everyone tomorrow", "发送邮件给团队", "通知团队", "Schedule a review of the directory"])
("unmarked paths do not replay the next paragraph %j", async action => {
  const limit = "Only edit these files:\nsrc/a.ts\nsrc/b.ts";
  const text = limit + "\n\n" + action;
  expect(extractSessionClues(text).constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const decision = dispatcher(() => auth).decide({ ...request, prompt: "Continue", handoffEvidence: handoff(), deliver });
  expect(decision.status).toBe("dispatched");
  expect(decision.decoratedPrompt).toContain(limit);
  expect(decision.decoratedPrompt).not.toContain(action.trim());
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: decision.decoratedPrompt }));
});

test("a separated phrase between unmarked paths cannot be replayed or shorten the list", async () => {
  fs.writeFileSync(file, turn("Only edit these files:\nsrc/a.ts\n\nEmail the team\nsrc/b.ts"));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each([" 和", " 及", "和", "及"])("preserve Chinese file conjunction %j across native handoff", async join => {
  const text = "不要修改 src/a.ts" + join + "\nsrc/b.ts";
  expect(extractSessionClues(text + "\n\nEmail the team").constraints).toEqual([text]);
  fs.writeFileSync(file, turn(text));
  expect(await ingest()).toMatchObject({ constraintsHead: [text] });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }).status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: expect.stringContaining(text) }));
});

test.each([" 和", " 及", "和\n请继续", "及\nEmail the team", "和\n发送邮件给团队", " 和\n## Next", " 及\n- "])
("dangling Chinese conjunction %j blocks delivery", async ending => {
  fs.writeFileSync(file, turn("不要修改 src/a.ts" + ending));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["总和", "涉及", "提及", "普及"])("complete Chinese word %s does not require another object", async word => {
  const text = "不要修改术语" + word;
  fs.writeFileSync(file, turn(text + "\nsrc/b.ts"));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const decision = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(decision.decoratedPrompt).not.toContain("src/b.ts");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: expect.stringContaining(text) }));
});

test.each(["任务 B:\nOnly edit b.ts\n任务 A:\nOnly edit a.ts", "任务 B: Only edit b.ts\n任务 A: Only edit a.ts",
  "任务 B：Only edit b.ts；任务 A：Only edit a.ts", "Task B\nOnly edit b.ts\n\nTask A\nOnly edit a.ts"])
("historical restrictions never change task bindings in %j", async prompt => {
  const a = "Only edit a.ts", b = "Only edit b.ts", earlier = "Never edit c.ts", later = "Never edit d.ts";
  fs.writeFileSync(file, [earlier, a, b, later].map(text => turn(text, ++now)).join(""));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const engine = dispatcher(() => auth);
  const result = engine.decide({ ...request, prompt, handoffEvidence: handoff(4) });
  const expected = [earlier, prompt, later].join("\n\n");
  expect(result.status).toBe("queued");
  expect(engine.queuedForSession(ref.sessionId)[0].prompt).toBe(expected);
  expect(result.decoratedPrompt).toBe(result.record.provenanceBanner + "\n\n" + expected);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  await ingest();
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.decoratedPrompt }));
  expect(deliver).toHaveBeenCalledTimes(1);
});

test("a fully covered reverse-order request is passed to delivery verbatim", async () => {
  const a = "Only edit a.ts", b = "Only edit b.ts";
  fs.writeFileSync(file, turn(a) + turn(b, ++now));
  await ingest();
  const prompt = "任务 B\n" + b + "\n\n任务 A\n" + a;
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff(2), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\n" + prompt }));
});

test.each(["src/a.ts\nsrc/b.ts", "a.ts\n\nb.ts", "src/only.ts\nunder/b.ts", "in/a.ts\nonly.ts", "src/a.ts\n- src/b.ts", "src/\nlib/", "`src/a.ts`\n`src/b.ts`",
  "文档/说明.md\n配置.json", "C:\\work\\a.ts\nC:\\work\\b.ts"])
("colonless unmarked path range reaches delivery intact %j", async paths => {
  for (const gap of ["\n", "\n\n", "\n\n\n"]) {
    const rule = "Only delete files" + gap + paths;
    expect(extractSessionClues(rule + "\n\nEmail the team").constraints).toEqual([rule]);
  }
  const rule = "Only delete files\n\n" + paths;
  fs.writeFileSync(file, turn(rule + "\n\nEmail the team"));
  expect(await ingest()).toMatchObject({ constraintsHead: [rule] });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const decision = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(decision.status).toBe("dispatched");
  expect(decision.decoratedPrompt).not.toContain("Email the team");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: expect.stringContaining(rule) }));
});

test.each(["src/a.ts and delete b.ts", "src/a.ts\nmaybe another file\nsrc/b.ts", "src/a.ts\n\nEmail the team\nsrc/b.ts",
  "src/a.ts, delete b.ts", "src/a.ts\n\nEmail the team about notes.md", "src/a.ts\n- ", "src/a.ts\nodd | directory\nsrc/b.ts"])
("an ambiguous unmarked range %j cannot become a broad permission", async paths => {
  fs.writeFileSync(file, turn("Only delete files\n\n" + paths));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["developer", "system"])("CLI and V2 ignore early %s instructions without a task window", async role => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const target = { ...ref, engine: "codex" as const };
  file = path.join(dir, "rollout-native.jsonl");
  const old = now - 7200000;
  fs.writeFileSync(file, line({ type: "session_meta", timestamp: old, payload: { id: ref.sessionId, cwd: "/work" } }) +
    line({ type: "response_item", timestamp: old, payload: { type: "message", role, content: [{ type: "input_text", text: "setup" }] } }) +
    line({ type: "event_msg", timestamp: now - 60000, payload: { type: "user_message", message: "real question" } }));
  const expected = { lastActivityAt: now - 60000, cacheState: "hot", cacheRemainingMs: 3540000 };
  expect(await ingest(target)).toMatchObject(expected);
  expect(await readNativeSessionCardWithCache(file, { computerId: ref.computerId, testRegistryPath: null })).toMatchObject({ card: expected });
  const out: string[] = [];
  await runHarnessCli(["snapshot", "--claude-root", dir, "--codex-root", dir, "--no-test-registry"], {}, s => out.push(s), () => {});
  expect(out[0].split("\n")[0]).toMatch(/cache=hot .*cacheRemaining=59m$/);
});

test.each(["completion", "transition", "passive"])("truncated metadata preserves independent %s progress across restart", async mode => {
  fs.writeFileSync(file, turn("initial"));
  await ingest();
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, dispatchId: "next", deliver }).status).toBe("queued");
  fs.appendFileSync(file, '{"type":"custom-title"');
  if (mode === "transition") {
    await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working", observedAt: ++now } });
    expect(store.getActivityVersion(ref)).toBe(2);
  }
  const version = mode === "transition" ? 3 : mode === "completion" ? 2 : 1;
  now++;
  expect(await store.ingest(ref, { recordPath: file, live: live(), managedTurnCompleted: mode !== "passive" }))
    .toMatchObject({ degradedReason: "truncated_trailing_line" });
  expect(store.getActivityVersion(ref)).toBe(version);
  expect(engine.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  store.close();
  store = open();
  fs.appendFileSync(file, ',"customTitle":"metadata"}\n');
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(version);
  const restored = dispatcher(() => auth);
  expect(restored.drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId).toBe(mode === "passive" ? undefined : "next");
  expect(restored.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(mode === "passive" ? 1 : 2);
});

test.each(["dispatched", "queued", "delivery_uncertain"])("an independent process replays only bound %s evidence", async status => {
  const { spawnSync } = await import("node:child_process");
  fs.writeFileSync(file, turn("Never edit bound.ts"));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: status === "queued" ? "working" : "idle" } });
  const req = { ...request, dispatchId: "restart", expectedSnapshotDigest: snapshot().snapshotDigest, handoffEvidence: handoff() };
  const deliver = vi.fn(() => ({ status: status === "delivery_uncertain" ? "delivery_uncertain" as const : "delivered" as const }));
  const original = dispatcher(() => auth).decide({ ...req, deliver });
  expect(original.status).toBe(status);
  expect(original.record.evidenceBinding).toMatch(/^[a-f0-9]{64}$/u);
  expect(deliver).toHaveBeenCalledTimes(status === "queued" ? 0 : 1);
  const ledger = path.join(dir, "queue.log");
  const before = fs.readFileSync(ledger, "utf8");
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import fs from "node:fs";
    import assert from "node:assert/strict";
    import { DispatchDecisionEngine, Ledger, evaluateHandoffSourceEvidence } from "./src/index.ts";
    const { req, auth, ledger, status, prompt } = JSON.parse(fs.readFileSync(0, "utf8"));
    let scope = auth, calls = 0;
    const engine = new DispatchDecisionEngine({ snapshots: { get: () => undefined, list: () => [] },
      authScope: () => scope, ledger: new Ledger(ledger) });
    const deliver = () => { calls++; return { status: "delivered" }; };
    assert.equal(evaluateHandoffSourceEvidence(req.handoffEvidence, { auth }).reason, "source_mismatch");
    for (const retry of [engine.decide({ ...req, deliver }), await engine.decideAsync({ ...req, deliver })]) {
      assert.equal(retry.status, status);
      assert.equal(retry.decoratedPrompt, prompt);
    }
    const deny = input => {
      const retry = engine.decide({ ...input, deliver });
      assert.equal(retry.reason, "source_mismatch");
      assert.equal(retry.decoratedPrompt, "");
      assert.ok(!JSON.stringify(retry).includes("bound.ts"));
    };
    for (const change of [{ userId: "other" }, { accountScope: "other" }, { currentAuthorizationRevision: 4 },
        { authorizedComputerIds: [] }, { authorizedEngines: [] }]) {
      scope = { ...auth, ...change };
      deny(req);
    }
    scope = auth;
    deny({ ...req, handoffEvidence: undefined });
    deny({ ...req, expectedSnapshotDigest: undefined });
    deny({ ...req, expectedSnapshotDigest: "other" });
    for (const change of [
      (slice, bundle) => bundle.sourceRef.sessionId = "other",
      (slice, bundle) => bundle.sourceTotalConstraintsCount++,
      slice => slice.items[0].text = "changed",
      slice => slice.items[0].protected = false,
      slice => slice.ref.computerId = "other",
      slice => slice.readAt++,
      slice => slice.authorizationRevision++,
      slice => slice.omittedCount++,
      slice => slice.snapshotDigest = "other",
    ]) {
      const copy = structuredClone(req);
      change(copy.handoffEvidence.evidenceResult.slice, copy.handoffEvidence);
      deny(copy);
    }
    assert.equal(calls, 0);
    console.log("verified");
  `], { input: JSON.stringify({ req, auth, ledger, status, prompt: original.decoratedPrompt }), encoding: "utf8", timeout: 15000 });
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout.trim()).toBe("verified");
  expect(fs.readFileSync(ledger, "utf8")).toBe(before);
  now++;
  const changed = handoff();
  expect(dispatcher(() => auth).decide({ ...req, handoffEvidence: changed, deliver })).toMatchObject({
    status: "target_unavailable", reason: "source_mismatch", decoratedPrompt: "" });
});

test("eviction does not invalidate a durable handoff or authorize another dispatch", async () => {
  const { bindEvidenceOwner } = await import("../src/snapshot-evidence.js");
  fs.writeFileSync(file, turn("Never edit protected.ts"));
  await ingest();
  const bundle = handoff();
  if (bundle.evidenceStatus !== "from_source_snapshot" || bundle.evidenceResult.status !== "ok") throw Error("missing evidence");
  const req = { ...request, dispatchId: "evicted", handoffEvidence: bundle };
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const first = dispatcher(() => auth).decide({ ...req, deliver });
  expect(first.status).toBe("dispatched");
  const retry = structuredClone(req);
  expect(evaluateHandoffSourceEvidence(retry.handoffEvidence, { auth }).allowed).toBe(true);
  const slice = bundle.evidenceResult.slice;
  for (let i = 1; i <= 16384; i++) bindEvidenceOwner({ ...slice, items: [], readAt: slice.readAt + i }, auth.userId);
  expect(evaluateHandoffSourceEvidence(retry.handoffEvidence, { auth })).toEqual({ allowed: false, reason: "source_mismatch" });
  const replay = dispatcher(() => auth);
  expect(replay.decide({ ...retry, deliver })).toMatchObject({ status: "dispatched", decoratedPrompt: first.decoratedPrompt });
  expect(replay.decide({ ...retry, dispatchId: "different", deliver })).toMatchObject({ reason: "source_mismatch", decoratedPrompt: "" });
  expect(deliver).toHaveBeenCalledTimes(1);
});

test.each(["missing", "changed"])("a %s binding cannot replay an admitted handoff even with a live proof", async mode => {
  fs.writeFileSync(file, turn("Never edit protected.ts"));
  await ingest();
  const req = { ...request, dispatchId: "bound", handoffEvidence: handoff() };
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const first = dispatcher(() => auth).decide({ ...req, deliver });
  expect(first.status).toBe("dispatched");
  const log = path.join(dir, "queue.log");
  const entries = fs.readFileSync(log, "utf8").trim().split("\n").map(entry => JSON.parse(entry));
  for (const entry of entries) {
    if (mode === "missing") delete entry.record.evidenceBinding;
    else entry.record.evidenceBinding = "altered";
  }
  fs.writeFileSync(log, entries.map(line).join(""));
  expect(dispatcher(() => auth).decide({ ...req, deliver })).toMatchObject({ reason: "source_mismatch", decoratedPrompt: "" });
  expect(deliver).toHaveBeenCalledTimes(1);
});

test.each(["portable", "local"])("pending rollback cannot release a persisted %s hold", async mode => {
  const original = turn("completed");
  fs.writeFileSync(file, original + line({ type: "user", timestamp: ++now, message: { content: "pending" } }));
  const before = await ingest();
  expect(before).toMatchObject({ lastHumanMessage: "pending" });
  const port = { enumerateAuthorizedSnapshots: store.enumerateAuthorizedSnapshots.bind(store),
    refreshForDispatch: store.refreshForDispatch.bind(store), getEvidenceSlice: store.getEvidenceSlice.bind(store) };
  const reader = () => new DispatchDecisionEngine({ ledger: new Ledger(path.join(dir, "pending.log")),
    snapshots: authorizedDispatchReader(mode === "local" ? store : port, () => auth) });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(reader().decide({ ...request, deliver }).status).toBe("dispatched");
  expect(reader().decide({ ...request, deliver }).status).toBe("queued");
  fs.writeFileSync(file, original);
  expect(await ingest()).toMatchObject({ lastHumanMessage: "completed", turnCount: before.turnCount, lastActivityAt: before.lastActivityAt });
  expect(reader().drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(1);
  fs.appendFileSync(file, turn("confirmed", ++now));
  await ingest();
  expect(reader().drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.each(["produced by this task", "built by the tool", "emitted during compilation", "derived from this input",
  "extracted from the archive", "installed by this task", "affected by the migration", "remaining after cleanup"])
("a restrictive modifier survives dispatch intact %s", async modifier => {
  const limit = "Only delete files\n" + modifier;
  fs.writeFileSync(file, turn(limit + "\nEmail everyone"));
  expect(await ingest()).toMatchObject({ constraintsHead: [limit] });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + limit }));
});

test.each(["Only delete files\nproduced by", "Only delete files\nspecially classified for migration",
  "Only delete files\nbuilt by CI and email everyone", ...["Email everyone", "notify ops", "Tell Jane", "Schedule review",
    "Contact support", "Message everyone", "remind staff", "ping team", "ask colleagues", "询问同事", "发邮件给大家",
    "通知团队", "unrelated phrase"].map(action => "Only edit:\n- a.ts\n- b.ts\n- " + action),
  "Only edit:\na.ts\nb.ts\nEmail everyone", "Only edit:\na.ts\nb.ts\nunrelated phrase"])
("unsafe scope or list action is never delivered %j", async text => {
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

for (const mode of ["explicit", "open_new", "drain"]) {
  test.each(["computer", "engine", "quota", ...(mode === "drain" ? [] : ["pool"])])
  ("reservation prevents " + mode + " delivery after loss of %s", async loss => {
    fs.writeFileSync(file, turn("ready"));
    if (mode !== "open_new") await store.ingest(ref, { recordPath: file, live: { ...live(), state: mode === "drain" ? "working" : "idle" } });
    const ledger = new Ledger(path.join(dir, "reservation.log"));
    const budget = new TaskBudgetController({ now: () => now, defaultMaxTokens: 500000 });
    const availableEngines: "cc"[] = ["cc"];
    let reserved = false;
    ledger.subscribe(entry => {
      if ((entry.record as { status?: string })?.status !== "delivery_uncertain") return;
      reserved = true;
      if (loss === "pool") availableEngines.pop();
      if (loss === "quota") budget.observeQuota("cc", { engine: "cc", sourceMode: "subscription", sourceAt: now, observedAt: now,
        windows: [{ id: "five_hour", label: "5h", usedPercent: 100, resetsAt: now + 3600000, lengthMinutes: 300 }] });
    });
    const engine = new DispatchDecisionEngine({ ledger, budget, snapshots: authorizedDispatchReader(store, () => auth),
      reasonLocale: "en", isComputerReady: () => !reserved || loss !== "computer", isEngineReady: () => !reserved || loss !== "engine" });
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    const initial = engine.decide({ ...request, dispatchId: "reserved", targetSessionId: mode === "open_new" ? undefined : ref.sessionId,
      computerId: ref.computerId, availableEngines, deliver });
    if (mode === "drain") {
      expect(initial.status).toBe("queued");
      now++;
      await ingest();
    }
    const result = mode === "drain" ? engine.drainNextIfIdle(ref.sessionId, deliver) : initial;
    expect(reserved).toBe(true);
    expect(result?.status).toBe("target_unavailable");
    expect(engine.getRecord("reserved")?.reason).toContain(loss === "computer" ? "computer offline" : "engine not ready or out of quota");
    expect(deliver).not.toHaveBeenCalled();
    expect(engine.queuedForSession(ref.sessionId)).toHaveLength(0);
  });
}

test.each(["cc", "codex"] as const)("a cwd switch during %s recovery preserves verified historical shell edits", async engine => {
  const target = { ...ref, engine };
  const message = (cwd: string) => engine === "cc" ? turn("work", now, "5m", cwd) :
    line({ type: "turn_context", timestamp: now, payload: { cwd } }) +
    line({ type: "event_msg", timestamp: now, payload: { type: "user_message", message: "work" } });
  fs.writeFileSync(file, (engine === "cc" ? "" : line({ type: "session_meta", timestamp: now, payload: { id: ref.sessionId, cwd: "/work" } })) + message("/work"));
  const shellObservation = { turnStart: 1, turnEnd: 5, explicitFiles: ["external.ts"], changedFiles: [], concurrentSessions: [] };
  const expected = { touchedFiles: ["/work/external.ts"] };
  expect(await store.ingest(target, { recordPath: file, live: live(target), shellObservation })).toMatchObject(expected);
  expect(await store.ingest(target, { recordPath: null, readError: "EACCES" })).toMatchObject({ readStatus: "unreadable" });
  store.close();
  store = open();
  now++;
  fs.appendFileSync(file, message("/other"));
  expect(await ingest(target)).toMatchObject(expected);
});

test("standalone Claude PR metadata leaves both CLI and V2 cache unknown", async () => {
  const prUrl = "https://github.com/example/project/pull/123";
  fs.writeFileSync(file, line({ type: "pr-link", timestamp: now, sessionId: ref.sessionId, cwd: "/work", prUrl }));
  const expected = { cacheState: "unknown", cacheRemainingMs: null, lastActivityAt: null };
  expect(await ingest()).toMatchObject({ ...expected, linkedPullRequests: [prUrl] });
  expect(await readNativeSessionCardWithCache(file, { computerId: ref.computerId, testRegistryPath: null })).toMatchObject({ card: { ...expected, linkedPullRequests: [prUrl] } });
  const out: string[] = [];
  await runHarnessCli(["snapshot", "--claude-root", dir, "--codex-root", dir, "--no-test-registry"], {}, s => out.push(s), () => {});
  expect(out[0]).toContain("cache=unknown");
  expect(out[0]).toContain("cacheRemaining=unknown");
  fs.appendFileSync(file, turn("real activity"));
  expect(await readNativeSessionCardWithCache(file, { computerId: ref.computerId, testRegistryPath: null })).toMatchObject({ card: { cacheState: "hot" } });
});

test.each([
  ["只修改 a.ts。", "在生产环境执行部署"], ["只修改 a.ts", "在生产环境发布新版本"],
  ["不要修改 a.ts。", "在工作目录运行检查"], ["只修改 a.ts。", "在生产环境，部署服务"],
  ["Only edit a.ts.", "In production deploy the service"], ["Never edit a.ts.", "For staging, run tests"],
  ["Only edit a.ts", "In production please restart the server"], ["Only edit a.ts", "For this project email everyone"],
  ["Only edit:\n- a.ts\n- b.ts", "In production run migrations"],
])("a scoped action after %j is not a condition: %j", async (rule, action) => {
  const expected = rule.replace(/。$/u, "");
  for (const gap of ["\n", "\n\n"]) expect(extractSessionClues(rule + gap + action).constraints).toEqual([expected]);
  fs.writeFileSync(file, turn(rule + "\n" + action));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + expected }));
});

test.each(["只修改 a.ts\n在执行部署之前", "禁止提交\n在运行检查之后", "Only edit files\nin the build directory",
  "Never publish\nunless the tests run successfully", "Only edit files\nfor this project",
  "Only edit files\nfor this release", "只修改 a.ts\n在部署目录下", "Never publish\nin case tests run twice"])
("keep genuine temporal and directory constraints %j", async rule => {
  fs.writeFileSync(file, turn(rule));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [rule] });
});

test.each([0, 1000])("restoring the second old turn with time delta %i does not release a versioned hold", async delta => {
  const first = turn("first", now - 2000);
  const history = first + turn("second", now - 2000 + delta);
  fs.writeFileSync(file, history);
  expect(await ingest()).toMatchObject({ turnCount: 2 });
  fs.writeFileSync(file, first);
  expect(await ingest()).toMatchObject({ turnCount: 1 });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const engine = dispatcher(() => auth);
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  store.close();
  store = open();
  fs.writeFileSync(file, history);
  expect(await ingest()).toMatchObject({ turnCount: 2, lastActivityAt: now - 2000 + delta });
  expect(store.getActivityVersion(ref)).toBe(1);
  const replay = dispatcher(() => auth);
  expect(replay.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(1);
  fs.appendFileSync(file, turn("new work", ++now));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(replay.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.each(["<command-name>/clear</command-name>", "<command-message>clear</command-message>",
  "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>"])
("local Claude wrapper %j cannot release delivery before a real prompt", async content => {
  const baseline = now;
  fs.writeFileSync(file, turn("initial"));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const engine = dispatcher(() => auth);
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  for (const text of [content, "<local-command-stdout>done</local-command-stdout>"]) {
    fs.appendFileSync(file, line({ type: "user", timestamp: ++now, message: { content: text } }));
    expect(await ingest()).toMatchObject({ turnCount: 1, lastHumanMessage: "initial", lastActivityAt: baseline });
    expect(store.getActivityVersion(ref)).toBe(1);
    expect(engine.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  }
  fs.appendFileSync(file, line({ type: "user", timestamp: ++now, message: { content: "private note" } }));
  expect(await ingest()).toMatchObject({ lastHumanMessage: "private note" });
  expect(engine.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.each(["skill", "image"])("Claude %s preserves real activity across checkpoint boundaries", async mode => {
  fs.writeFileSync(file, turn("first"));
  await ingest();
  const content = mode === "skill" ? "<command-message>review</command-message>\n<command-name>/review</command-name>" : [{ type: "image" }];
  fs.appendFileSync(file, line({ type: "user", timestamp: ++now, message: { content } }));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(mode === "skill" ? 1 : 2);
  store.close();
  store = open();
  fs.appendFileSync(file, line({ type: "api-request", timestamp: ++now }));
  expect(await ingest()).toMatchObject({ turnCount: 2, lastHumanMessage: "first", cacheState: "hot" });
});

test.each(["model", "flag"])("a synthetic Claude %s error followed by sidebar metadata is not activity", async mode => {
  const prUrl = "https://github.com/example/project/pull/123";
  fs.writeFileSync(file, line({ type: "assistant", cwd: "/work", timestamp: now,
    isApiErrorMessage: mode === "flag", message: { model: mode === "model" ? "<synthetic>" : "demo", content: [] } }));
  const expected = { lastActivityAt: null, cacheState: "unknown", cacheRemainingMs: null };
  expect(await ingest()).toMatchObject(expected);
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  fs.appendFileSync(file, line({ type: "pr-link", timestamp: ++now, prUrl }));
  expect(await ingest()).toMatchObject({ ...expected, linkedPullRequests: [prUrl] });
  expect(store.getActivityVersion(ref)).toBe(1);
  expect(engine.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(await readNativeSessionCardWithCache(file, { computerId: ref.computerId, testRegistryPath: null }))
    .toMatchObject({ card: { ...expected, linkedPullRequests: [prUrl] } });
  const { readClaudeCodeSession } = await import("../src/native/claude-code.js");
  await readClaudeCodeSession(file, { computerId: ref.computerId, onSpans: spans => {
    expect(spans).toHaveLength(1);
    expect(spans[0].pullRequests.size).toBe(0);
  } });
});

test.each(["failed", "pending", "missing-id", "success", "failed-item", "completed-item"])
("Codex CLI and V2 require confirmed writes for a %s operation", async mode => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const target = { ...ref, engine: "codex" as const };
  file = path.join(dir, "rollout-native.jsonl");
  const cold = now - 3700000;
  const event = (payload: object, timestamp = now) => line({ type: "event_msg", timestamp, payload });
  fs.writeFileSync(file, line({ type: "session_meta", timestamp: cold, payload: { id: ref.sessionId, cwd: "/work" } }) +
    event({ type: "user_message", message: "initial" }, cold) +
    event({ type: "token_count", info: { last_token_usage: { input_tokens: 400 } } }, cold) +
    event({ type: "task_complete" }, cold));
  await ingest(target);
  fs.appendFileSync(file, event({ type: "task_started" }));
  const command = "echo result > result.txt";
  if (mode.endsWith("-item")) {
    fs.appendFileSync(file, event({ type: "item_completed", item: { type: "CommandExecution", command,
      status: mode === "failed-item" ? "failed" : "completed" } }));
  } else {
    fs.appendFileSync(file, event({ type: "exec_command_begin", command, call_id: mode === "missing-id" ? undefined : "call" }));
    await ingest(target);
    if (mode !== "pending") fs.appendFileSync(file, event({ type: "exec_command_end", call_id: "call", exit_code: mode === "success" ? 0 : 1 }));
  }
  const hot = mode === "success" || mode === "completed-item";
  const expected = { cacheState: hot ? "hot" : "cold", lastActivityAt: hot ? now : cold, cacheRemainingMs: hot ? 3600000 : 0 };
  expect(await ingest(target)).toMatchObject(expected);
  expect(await readNativeSessionCardWithCache(file, { computerId: ref.computerId, testRegistryPath: null })).toMatchObject({ card: expected });
  const out: string[] = [];
  await runHarnessCli(["snapshot", "--claude-root", dir, "--codex-root", dir, "--no-test-registry"], {}, s => out.push(s), () => {});
  expect(out[0].split("\n")[0]).toMatch(hot ? /cache=hot .*cacheRemaining=60m$/ : /cache=cold .*cacheRemaining=cold$/);
});

test.each([undefined, 7])("intent ranks independently of protected history with prompt tokens %s", async promptTokens => {
  const rule = "Never touch the refund and avatar modules";
  fs.writeFileSync(file, turn(rule));
  await ingest();
  const target = { ...ref, sessionId: "reset" };
  const targetFile = path.join(dir, target.sessionId + ".jsonl");
  fs.writeFileSync(targetFile, turn("password reset"));
  await store.ingest(target, { recordPath: targetFile, live: live(target) });
  const engine = dispatcher(() => auth);
  const req = { taskId: "intent", workspaceDir: "/work", prompt: "Continue password reset", promptTokens, handoffEvidence: handoff() };
  const preview = engine.selectCandidates(req);
  expect(preview.map(c => c.session.sessionId)).toEqual(["reset", ref.sessionId]);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = engine.decide({ ...req, deliver });
  const body = req.prompt + "\n\n" + rule;
  expect(result.status).toBe("dispatched");
  expect(result.selectedSession?.sessionId).toBe("reset");
  expect(result.candidates.map(c => [c.session.sessionId, c.score, c.matchedKeywords]))
    .toEqual(preview.map(c => [c.session.sessionId, c.score, c.matchedKeywords]));
  const tokens = promptTokens === undefined ? Math.ceil(body.length / 4) : promptTokens + Math.ceil((body.length - req.prompt.length) / 4);
  expect(result.record.estimate?.promptTokens).toBe(tokens);
  expect(result.candidates.every(c => c.estimate.promptTokens === tokens)).toBe(true);
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "reset", decoratedPrompt: result.record.provenanceBanner + "\n\n" + body }));
});

function claudeWrite(name: "Edit" | "Bash", path: string) {
  return line({ type: "user", timestamp: now, cwd: "/work", message: { content: "write" } }) +
    line({ type: "assistant", timestamp: now, cwd: "/work", message: { stop_reason: "tool_use", usage: { input_tokens: 1000 },
      content: [{ type: "tool_use", id: "write", name, input: name === "Edit" ? { file_path: path } : { command: "echo ok > " + path } }] } });
}
const writeResult = (failed = false) => line({ type: "user", timestamp: now, message: {
  content: [{ type: "tool_result", tool_use_id: "write", is_error: failed, content: failed ? "Error at result.txt" : "ok" }] } });

test.each(["Edit", "Bash", "folded", "replacement"])("lost %s evidence cannot release an admitted queue", async mode => {
  const base = claudeWrite(mode === "Bash" ? "Bash" : "Edit", "result.txt");
  const suffix = mode === "folded" ? turn("later", now) : "";
  const body = base + writeResult() + suffix;
  fs.writeFileSync(file, body);
  const before = await ingest();
  expect(before).toMatchObject({ touchedFiles: ["/work/result.txt"] });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const engine = dispatcher(() => auth);
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  if (mode === "folded") fs.writeFileSync(file, base + suffix);
  else if (mode === "replacement") fs.writeFileSync(file, claudeWrite("Edit", "other.txt") + writeResult());
  else fs.truncateSync(file, Buffer.byteLength(base));
  expect(await ingest()).toMatchObject({ touchedFiles: mode === "replacement" ? ["/work/other.txt"] : [],
    turnCount: before.turnCount, lastActivityAt: before.lastActivityAt });
  expect(store.getActivityVersion(ref)).toBe(1);
  expect(engine.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  store.close();
  store = open();
  const replay = dispatcher(() => auth);
  fs.writeFileSync(file, body);
  expect(await ingest()).toMatchObject({ touchedFiles: ["/work/result.txt"] });
  expect(store.getActivityVersion(ref)).toBe(1);
  expect(replay.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(1);
  fs.appendFileSync(file, turn("confirmed", ++now));
  await ingest();
  expect(replay.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.each(["Only deploy\nfollowing approval from QA", "Only deploy\nfollowing written approval by the owner",
  "只允许部署\n到测试环境", "仅允许部署\n至预发布环境", "只允许部署\n往测试集群", "只允许发送\n向指定用户"])
("approval and destination survive handoff %j", async rule => {
  const unrelated = "在生产环境执行部署";
  expect(extractSessionClues(rule + "\n" + unrelated).constraints).toEqual([rule]);
  fs.writeFileSync(file, turn(rule + "\n" + unrelated));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [rule] });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + rule }));
});

test.each(["Only deploy\nfollowing approval from", "Only deploy\nfollowing", "Only deploy\nsubjected to additional review",
  "Only deploy\nUAT", "Only deploy\ntest environment", "Only deploy\nrelease approval", "Only deploy\nstaging.example",
  "Only deploy\nQA clearance needed", "Only deploy\nrestricted to staging", "Only deploy\nfollowing approval from QA and delete data.db",
  "只允许部署\n到", "只允许部署\n往生产环境执行部署", "只允许部署\n经业务方核准", "只允许部署\n限测试环境",
  "Only deploy\nfollowing approval from QA\nrestricted to staging"])
("incomplete adjacent limitation blocks a broader dispatch %j", async rule => {
  fs.writeFileSync(file, turn(rule) + turn("unrelated", ++now));
  await ingest();
  store.close();
  store = open();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

for (const tool of ["Edit", "Bash"] as const) {
  test.each(["failed", "pending", "success"])("Claude confirmed " + tool + " writes agree for %s results", async mode => {
    fs.writeFileSync(file, claudeWrite(tool, "result.txt") + (mode === "pending" ? "" : writeResult(mode === "failed")) +
      line({ type: "assistant", timestamp: now, message: { stop_reason: "end_turn" } }));
    const options = { computerId: ref.computerId, testRegistryPath: null };
    const touchedFiles = mode === "success" ? ["/work/result.txt"] : [];
    expect(await ingest()).toMatchObject({ touchedFiles, mentionedFiles: mode === "failed" ? ["result.txt"] : [] });
    expect(await readNativeSessionCardWithCache(file, options)).toMatchObject({ card: { touchedFiles } });
    if (tool === "Bash") expect(await readNativeSessionCard(file, options)).toMatchObject({ touchedFiles: ["/work/result.txt"] });
    const out: string[] = [];
    await runHarnessCli(["snapshot", "--claude-root", dir, "--codex-root", dir, "--no-test-registry", "--json"], {}, s => out.push(s), () => {});
    expect(JSON.parse(out[0])[0].touchedFiles).toEqual(touchedFiles);
  });
}

test("both Claude readers retain distinct sidebar links before the first real turn", async () => {
  const urls = ["https://github.com/example/project/pull/123", "https://github.com/example/project/pull/124"];
  fs.writeFileSync(file, [...urls, urls[0]].map(prUrl => line({ type: "pr-link", timestamp: now, prUrl })).join("") + turn("actual work", ++now));
  const options = { computerId: ref.computerId, testRegistryPath: null };
  const expected = { linkedPullRequests: urls, turnCount: 1, lastHumanMessage: "actual work", lastActivityAt: now };
  expect(await readNativeSessionCard(file, options)).toMatchObject(expected);
  expect(await readNativeSessionCardWithCache(file, options)).toMatchObject({ card: expected });
  expect(await ingest()).toMatchObject(expected);
});

test("legacy PR-only cards preserve the link without claiming cache activity", async () => {
  const prUrl = "https://github.com/example/project/pull/456";
  fs.writeFileSync(file, line({ type: "pr-link", timestamp: now, prUrl }));
  const options = { computerId: ref.computerId, testRegistryPath: null, now: () => now };
  expect(await readNativeSessionCard(file, options)).toMatchObject({ linkedPullRequests: [prUrl],
    lastActivityAt: 0, cacheState: "cold", turnCount: 0 });
  const expected = { linkedPullRequests: [prUrl], lastActivityAt: null, cacheState: "unknown", cacheRemainingMs: null };
  expect(await readNativeSessionCardWithCache(file, options)).toMatchObject({ card: expected });
  expect(await ingest()).toMatchObject(expected);
});

test.each([
  "Only delete files\n\n\x60\x60\x60\nsrc/a.ts\nsrc/b.ts\n\x60\x60\x60",
  "Only delete files:\n~~~text\n- src/a.ts\n~~~",
  "Only deploy\n\n~~~\nstaging", "只允许修改\n\n~~~\na.ts\n运行测试\n~~~",
  "Only delete files\n\x60\x60\x60\nsrc/a.ts\ntoken=example\n\x60\x60\x60",
  "Only edit:\n- a.ts\n\nrestricted to staging", "Only edit:\n- 'src/a.ts",
  "Only deploy\n\nrestricted to staging", "Only deploy\n \t\n\nUAT", "只允许部署\n\n限测试环境",
  "Only delete files\n\nolder than 30 days\n\nand smaller than 10 MB",
  "Only delete files\n\nolder than 30 days\n \nor newer than 10 days",
  "Only edit \x60src/hello;world.ts", "Only edit 'src/a. b.ts", 'Only edit "src/a.ts', "只修改「路径；文件.ts",
])("ambiguous protected range cannot dispatch a shortened rule %j", async rule => {
  fs.writeFileSync(file, turn(rule) + turn("next turn", ++now));
  await ingest();
  store.close();
  store = open();
  expect(evidence()).toMatchObject({ slice: { protectedItemsOmitted: true } });
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each([
  ["Only edit \x60src/hello;world.ts\x60", "; Run tests"],
  ["Only edit 'src/hello;world.ts'", ""], ['Only edit "src/hello.world.ts"', ""],
  ['Only edit "src/a. b! c? d.ts"', "; Run tests"],
  ["只修改“目录/一；二。三！四？五.ts”", "。运行测试"], ["只修改「路径；文件.ts」", ""],
  ["Only edit a.ts.", "\n\nFix the login bug"], ["Only edit a.ts.", "\n\n~~~sh\nrun test\n~~~"],
  ["Only edit a.ts.", "\n\n\x60\x60\x60\nsrc/b.ts\n\x60\x60\x60"],
  ["Only delete files\n\nolder than 30 days", ""],
])("protected range delivered verbatim %j before %j", async (rule, rest) => {
  expect(extractSessionClues(rule + rest).constraints).toEqual([rule]);
  fs.writeFileSync(file, turn(rule + rest));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + rule }));
});

test("compaction updates estimates without acknowledging a queued delivery", async () => {
  const at = now;
  fs.writeFileSync(file, turn("initial"));
  expect(await ingest()).toMatchObject({ contextTokens: 160001, lastActivityAt: at });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  let engine = dispatcher(() => auth);
  expect(engine.decide({ ...request, taskId: "first", deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  for (const postTokens of [8000, 0]) {
    fs.appendFileSync(file, line({ type: "system", subtype: "compact_boundary", timestamp: ++now, compactMetadata: { postTokens } }));
    expect(await ingest()).toMatchObject({ contextTokens: postTokens, lastActivityAt: at, turnCount: 1 });
    expect(store.getActivityVersion(ref)).toBe(1);
    expect(engine.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
    store.close();
    store = open();
    engine = dispatcher(() => auth);
    expect(engine.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  }
  fs.appendFileSync(file, turn("confirmed", ++now));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(engine.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(engine.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.each(["session_meta", "custom-title", "summary", "file-history-snapshot", "empty"])(
  "metadata-only %s has no cache time until native activity", async type => {
    const codex = type === "session_meta";
    const target: SessionRef = { ...ref, engine: codex ? "codex" : "cc" };
    if (codex) file = path.join(dir, "rollout-native.jsonl");
    fs.writeFileSync(file, type === "empty" ? "" : line({ type, timestamp: now, payload: { id: ref.sessionId, cwd: "/work" } }));
    const options = { computerId: ref.computerId, testRegistryPath: null, now: () => now };
    expect(await readNativeSessionCard(file, options)).toMatchObject({ lastActivityAt: 0, cacheState: "cold" });
    const expected = { lastActivityAt: null, cacheState: "unknown", cacheRemainingMs: null };
    expect(await readNativeSessionCardWithCache(file, options)).toMatchObject({ card: expected });
    expect(await ingest(target)).toMatchObject(expected);
    const out: string[] = [];
    await runHarnessCli(["snapshot", "--claude-root", dir, "--codex-root", dir, "--no-test-registry"], {}, s => out.push(s), () => {});
    expect(out[0]).toMatch(/cache=unknown.*cacheRemaining=unknown/u);
    now++;
    fs.appendFileSync(file, codex ? line({ type: "event_msg", timestamp: now, payload: { type: "user_message", message: "hello" } }) : turn("hello"));
    const active = { lastActivityAt: now, cacheState: "hot" };
    expect(await readNativeSessionCardWithCache(file, options)).toMatchObject({ card: active });
    expect(await ingest(target)).toMatchObject(active);
  });

test.each(["- if QA approves", "* unless staging fails", "1. 在测试环境", "  + restricted to staging",
  "• following approval from QA", "\n2) subject to review", "- QA clearance needed", "- if", "- 在指定时间之前"])
("a marked qualifier cannot silently broaden deployment %j", async qualifier => {
  fs.writeFileSync(file, turn("Only deploy\n" + qualifier));
  await ingest();
  expect(evidence()).toMatchObject({ slice: { protectedItemsOmitted: true } });
  const deliver = vi.fn();
  const engine = dispatcher(() => auth);
  const req = { ...request, handoffEvidence: handoff() };
  expect(engine.selectCandidates(req)).toEqual([]);
  expect(engine.decide({ ...req, deliver })).toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each([
  ["Only edit a.ts", "Do not touch b.ts"], ["Only edit a.ts", "Don't touch b.ts"],
  ["Only edit a.ts", "Don’t touch b.ts"], ["Only edit a.ts", "- Do not touch config.ts"],
  ["Only edit a.ts", "- Never delete db"], ["1. Only edit a.ts", "2. Never touch b.ts"],
  ["Do not change users' preferences."], ["Do not change Chris' preferences."],
  ["Do not change the condition \x60x != y\x60."], ["Only delete files matching \x60log-??.txt\x60."],
  ["Do not edit 'src/hello;world.ts'."],
].map(rules => ({ rules })))("independent protected instructions are delivered exactly once $rules", async ({ rules }) => {
  const text = rules.join("\n");
  expect(extractSessionClues(text).constraints).toEqual(rules);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(rules.length), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + text }));
});

test.each(["Do not change users' file 'src/a.ts", "Do not change Chris' file \x60src/a.ts", "只修改'src/a.ts"])
("a possessive cannot mask an unclosed quote %j", async text => {
  fs.writeFileSync(file, turn(text));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() }).reason).toBe("protected_evidence_incomplete");
});

for (const engine of ["cc", "codex"] as const) {
  test.each([false, true])(engine + " visible turns before a torn title cannot acknowledge dispatch with prior history %s", async prior => {
    const target = { ...ref, engine };
    const transcript = (message: string) => engine === "cc" ? turn(message) :
      line({ type: "event_msg", timestamp: now, payload: { type: "user_message", message } }) +
      line({ type: "event_msg", timestamp: now, payload: { type: "token_count", info: { last_token_usage: { input_tokens: 8000 } } } });
    fs.writeFileSync(file, engine === "cc" ? "" : line({ type: "session_meta", timestamp: now, payload: { id: target.sessionId, cwd: "/work" } }));
    if (prior) {
      fs.appendFileSync(file, transcript("older"));
      await ingest(target);
      now++;
    }
    const expectedBase = prior ? 2 : 1;
    const visible = { turnCount: expectedBase, lastActivityAt: now };
    fs.appendFileSync(file, transcript("visible") + '{"type":"custom-title"');
    expect(await ingest(target)).toMatchObject({ ...visible, readStatus: "partial", degradedReason: "truncated_trailing_line" });
    expect(store.getActivityVersion(target)).toBe(1);
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    const first = dispatcher(() => auth);
    expect(first.decide({ ...request, deliver }).status).toBe("dispatched");
    expect(first.decide({ ...request, dispatchId: "waiting", deliver }).status).toBe("queued");
    store.close();
    store = open();
    fs.appendFileSync(file, ',"customTitle":"metadata"}\n');
    expect(await ingest(target)).toMatchObject({ ...visible, readStatus: "fresh" });
    expect(store.getActivityVersion(target)).toBe(expectedBase);
    const replay = dispatcher(() => auth);
    expect(replay.drainNextIfIdle(target.sessionId, deliver)).toBeNull();
    expect(deliver).toHaveBeenCalledTimes(1);
    now++;
    fs.appendFileSync(file, transcript("acknowledged"));
    await ingest(target);
    expect(store.getActivityVersion(target)).toBe(expectedBase + 1);
    expect(replay.drainNextIfIdle(target.sessionId, deliver)?.item.dispatchId).toBe("waiting");
    expect(deliver).toHaveBeenCalledTimes(2);
  });
}

for (const promptTokens of [undefined, 7]) {
  test.each([0, -1])("preview includes handoff cost at budget margin %s with prompt tokens " + promptTokens, async margin => {
    fs.writeFileSync(file, turn("Never edit the deployment configuration without approval from QA"));
    await ingest();
    const req = { ...request, promptTokens, handoffEvidence: handoff() };
    const baseline = dispatcher(() => auth);
    const estimate = baseline.selectCandidates(req)[0].estimate;
    expect(estimate.promptTokens).toBeGreaterThan(baseline.selectCandidates({ ...request, promptTokens })[0].estimate.promptTokens);
    const budget = new TaskBudgetController({ defaultMaxTokens: estimate.estimatedTokens + margin });
    const engine = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(store, () => auth), budget });
    const preview = engine.selectCandidates(req);
    expect(preview[0].estimate).toEqual(estimate);
    const gate = budget.canDispatch(req.taskId, preview[0].estimate.estimatedTokens);
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    const result = engine.decide({ ...req, deliver });
    expect(result.candidates[0].estimate).toEqual(estimate);
    expect(result.record.estimate).toEqual(estimate);
    expect(result.status).toBe(margin ? "budget_exceeded" : "dispatched");
    expect(deliver).toHaveBeenCalledTimes(margin ? 0 : 1);
    expect(gate.allowed).toBe(!margin);
  });
}

test.each([
  "Never edit src/a.ts\n           src/b.ts\n           src/c.ts",
  "Never edit src/a.ts\nsrc/b.ts\nsrc/c.ts",
  "Only edit src/a.ts\nsrc/b.ts\nsrc/c.ts",
  "Only edit a.ts\n  b.ts\n  c.ts",
  "Do not touch src/a.ts\n\n  src/b.ts\n  src/c.ts",
  "不要修改 src/a.ts\n  src/b.ts\n  src/c.ts",
  "Never edit C:\\src\\a.ts\n  C:\\src\\b.ts",
  "Never edit \x60src/a.ts\x60\n  \x60src/b.ts\x60",
])("a wrapped path restriction survives the queue verbatim %j", async rule => {
  const text = rule + "\nFix unrelated.ts";
  expect(extractSessionClues(text).constraints).toEqual([rule]);
  fs.writeFileSync(file, turn(text));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const engine = dispatcher(() => auth);
  const decision = engine.decide({ ...request, handoffEvidence: handoff() });
  expect(decision.status).toBe("queued");
  const decoratedPrompt = decision.record.provenanceBanner + "\n\ncontinue\n\n" + rule;
  expect(decision.decoratedPrompt).toBe(decoratedPrompt);
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt }));
});

test.each([["Never edit config.ts.", "Edit src/b.ts"], ["Never edit a.ts", "Fix src/b.ts"],
  ["Only edit src/a.ts.", "src/b.ts"], ["Never edit src/a.ts", "Run tests"]])
("standalone task after %s stays separate from path continuations %s", async (rule, task) => {
  fs.writeFileSync(file, turn(rule + "\n" + task));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [rule] });
});

test.each([
  { status: "declined", exit_code: null, success: false }, { status: "failed", exit_code: 0, success: false },
  { status: "cancelled", exit_code: null, success: false }, { status: "in_progress", exit_code: 0, success: false },
  { status: "completed", exit_code: 1, success: false }, { status: "completed", exitCode: 1, success: false },
  { status: "completed", exit_code: "0", success: false }, { exit_code: null, success: false },
  { status: "completed", exit_code: 0, success: true }, { status: "completed", exit_code: null, success: true },
  { status: "completed", success: true }, { exitCode: 0, success: true }, { exit_code: 0, success: true },
])("Codex command confirmation controls cache and dispatch %j", async ({ success, ...outcome }) => {
  const target = { ...ref, engine: "codex" as const };
  file = path.join(dir, "rollout-native.jsonl");
  const cold = now - 3700000;
  const event = (payload: object, timestamp = cold) => line({ type: "event_msg", timestamp, payload });
  fs.writeFileSync(file, line({ type: "session_meta", timestamp: cold, payload: { id: ref.sessionId, cwd: "/work" } }) +
    event({ type: "user_message", message: "initial" }) +
    event({ type: "token_count", info: { last_token_usage: { input_tokens: 400 } } }) + event({ type: "task_complete" }));
  await ingest(target);
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  fs.appendFileSync(file, event({ type: "task_started" }, now) + event({ type: "item_completed", item: {
    type: "CommandExecution", command: "echo result > result.txt", ...outcome,
    aggregated_output: success ? "" : "result.txt failed", stderr: outcome.status === "declined" ? "result.txt declined" : "",
  } }, now) + event({ type: "task_complete" }, now));
  const expected = { touchedFiles: success ? ["/work/result.txt"] : [], cacheState: success ? "hot" : "cold",
    lastActivityAt: success ? now : cold, cacheRemainingMs: success ? 3600000 : 0 };
  expect(await ingest(target)).toMatchObject({ ...expected, mentionedFiles: success ? [] : ["result.txt"] });
  expect(await readNativeSessionCardWithCache(file, { computerId: ref.computerId, testRegistryPath: null, now: () => now }))
    .toMatchObject({ card: expected });
  expect(store.getActivityVersion(target)).toBe(success ? 2 : 1);
  expect(engine.drainNextIfIdle(target.sessionId, deliver)?.status).toBe(success ? "dispatched" : undefined);
  expect(deliver).toHaveBeenCalledTimes(success ? 2 : 1);
});

for (const engine of ["cc", "codex"] as const) {
  test(engine + " a complete new turn before a torn title releases an older hold once fresh", async () => {
    const target = { ...ref, engine };
    const transcript = (message: string) => engine === "cc" ? turn(message) :
      line({ type: "event_msg", timestamp: now, payload: { type: "user_message", message } }) +
      line({ type: "event_msg", timestamp: now, payload: { type: "token_count", info: { last_token_usage: { input_tokens: 8000 } } } });
    const header = engine === "cc" ? "" : line({ type: "session_meta", timestamp: now, payload: { id: target.sessionId, cwd: "/work" } });
    fs.writeFileSync(file, header + transcript("first"));
    await ingest(target);
    expect(store.getActivityVersion(target)).toBe(1);
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    const first = dispatcher(() => auth);
    expect(first.decide({ ...request, deliver }).status).toBe("dispatched");
    expect(first.decide({ ...request, dispatchId: "waiting", deliver }).status).toBe("queued");
    now++;
    fs.appendFileSync(file, transcript("acknowledged") + '{"type":"custom-title"');
    expect(await ingest(target)).toMatchObject({ turnCount: 2, lastActivityAt: now, readStatus: "partial", degradedReason: "truncated_trailing_line" });
    expect(store.getActivityVersion(target)).toBe(1);
    expect(first.drainNextIfIdle(target.sessionId, deliver)).toBeNull();
    store.close();
    store = open();
    const replay = dispatcher(() => auth);
    await ingest(target);
    expect(store.getActivityVersion(target)).toBe(1);
    expect(replay.drainNextIfIdle(target.sessionId, deliver)).toBeNull();
    fs.appendFileSync(file, ',"customTitle":"updated"}\n');
    expect(await ingest(target)).toMatchObject({ turnCount: 2, lastActivityAt: now, readStatus: "fresh" });
    expect(store.getActivityVersion(target)).toBe(2);
    expect(replay.drainNextIfIdle(target.sessionId, deliver)?.item.dispatchId).toBe("waiting");
    expect(replay.drainNextIfIdle(target.sessionId, deliver)).toBeNull();
    expect(deliver).toHaveBeenCalledTimes(2);
  });
}

test.each(["Never edit src/a.ts\n- src/b.ts", "Never edit src/a.ts\n  src/only.ts", "Only edit src/a.ts\n  src/b.ts and delete c.ts"])
("ambiguous path continuation cannot drop a target %j", async text => {
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["completion", "turn", "metadata"])("a partial delivery tracks visible activity across restart and %s", async mode => {
  fs.writeFileSync(file, turn("initial"));
  await ingest();
  fs.appendFileSync(file, turn("visible", ++now) + '{"type":"custom-title"');
  expect(await ingest()).toMatchObject({ readStatus: "partial", turnCount: 2 });
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  store.close();
  store = open();
  fs.appendFileSync(file, ',"customTitle":"updated"}\n' + (mode === "turn" ? turn("confirmed", ++now) : ""));
  expect(await store.ingest(ref, { recordPath: file, live: live(), managedTurnCompleted: mode === "completion" }))
    .toMatchObject({ readStatus: "fresh" });
  expect(store.getActivityVersion(ref)).toBe(2);
  store.close();
  store = open();
  const replay = dispatcher(() => auth);
  if (mode === "metadata") {
    expect(replay.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
    fs.appendFileSync(file, line({ type: "system", subtype: "compact_boundary", timestamp: ++now, compactMetadata: { postTokens: 100 } }));
    await ingest();
    expect(replay.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
    await store.ingest(ref, { recordPath: file, live: live(), managedTurnCompleted: true });
  }
  expect(replay.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test("an older Codex catalog row cannot restore an archived session or overwrite metadata", async () => {
  const target = { ...ref, engine: "codex" as const };
  fs.writeFileSync(file, line({ type: "session_meta", timestamp: now, payload: { id: target.sessionId } }) +
    line({ type: "event_msg", timestamp: now, payload: { type: "token_count", info: { last_token_usage: { input_tokens: 500 } } } }));
  const current = { workspaceDir: "/current", title: "current", origin: "desktop", workItemId: "current" };
  await store.ingest(target, { ...current, recordPath: file, live: live(target), archived: true });
  now++;
  await store.ingest(target, { live: live(target), archived: undefined });
  store.close();
  store = open();
  const stale = { workspaceDir: "/stale", title: "old", origin: "cli", workItemId: "old" };
  expect(await store.ingest(target, { ...stale, live: { ...live(target), observedAt: now - 80000 }, archived: false }))
    .toMatchObject({ ...current, readStatus: "fresh", lifecycle: "archived" });
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver }).status).toBe("target_unavailable");
  expect(deliver).not.toHaveBeenCalled();
  now++;
  expect(await store.ingest(target, { ...stale, live: live(target), archived: false }))
    .toMatchObject({ ...stale, lifecycle: "idle_open" });
  expect(await store.ingest(target, { live: { ...live(target), observedAt: now - 80000 }, archived: true }))
    .toMatchObject({ lifecycle: "idle_open" });
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
});

test.each(["exec_command_end", "McpToolCall"])("a PR URL in %s is metadata until actual work", async mode => {
  file = path.join(dir, "rollout-native.jsonl");
  const target = { ...ref, engine: "codex" as const };
  const cold = now - 3700000;
  const prUrl = "https://github.com/example/project/pull/567";
  const event = (payload: object, timestamp = now) => line({ type: "event_msg", timestamp, payload });
  fs.writeFileSync(file, line({ type: "session_meta", timestamp: cold, payload: { id: target.sessionId, cwd: "/work" } }) +
    event({ type: "user_message", message: "initial" }, cold) +
    event({ type: "token_count", info: { last_token_usage: { input_tokens: 400 } } }, cold) + event({ type: "task_complete" }, cold));
  await ingest(target);
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, deliver }).status).toBe("queued");
  fs.appendFileSync(file, event({ type: "task_started" }) +
    event(mode === "exec_command_end" ? { type: mode, exit_code: 1, aggregated_output: "failed " + prUrl } :
      { type: "item_completed", item: { type: mode, result: prUrl } }) + event({ type: "task_complete" }));
  const expected = { lastActivityAt: cold, cacheState: "cold", linkedPullRequests: [prUrl], touchedFiles: [] };
  expect(await ingest(target)).toMatchObject(expected);
  const options = { computerId: ref.computerId, now: () => now, testRegistryPath: null };
  expect(await readNativeSessionCardWithCache(file, options)).toMatchObject({ card: expected });
  expect(store.getActivityVersion(target)).toBe(1);
  expect(engine.drainNextIfIdle(target.sessionId, deliver)).toBeNull();
  now++;
  fs.appendFileSync(file, event({ type: "task_started" }) + event({ type: "item_completed", item: {
    type: "CommandExecution", command: "echo ok > result.txt", status: "completed", exit_code: 0, aggregated_output: prUrl,
  } }) + event({ type: "task_complete" }));
  const confirmed = { lastActivityAt: now, cacheState: "hot", linkedPullRequests: [prUrl], touchedFiles: ["/work/result.txt"] };
  expect(await ingest(target)).toMatchObject(confirmed);
  expect(await readNativeSessionCardWithCache(file, options)).toMatchObject({ card: confirmed });
  expect(store.getActivityVersion(target)).toBe(2);
  expect(engine.drainNextIfIdle(target.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test("public Claude event replay preserves pre-turn links without adding activity", async () => {
  const urls = ["https://github.com/example/project/pull/77", "https://github.com/example/project/pull/78"];
  const options = { computerId: ref.computerId, testRegistryPath: null, now: () => now };
  fs.writeFileSync(file, [...urls, urls[0]].map(prUrl => line({ type: "pr-link", timestamp: now, prUrl })).join(""));
  expect((await readNativeSession(file, options)).events).toEqual([]);
  expect(await readNativeSessionCardWithCache(file, options)).toMatchObject({ card: { linkedPullRequests: urls, cacheState: "unknown" } });
  fs.appendFileSync(file, turn("actual work", ++now));
  const read = await readNativeSession(file, options);
  expect(read.events.map(event => event.type)).toEqual(["turn_started", "turn_completed"]);
  expect(read.events[1]).toMatchObject({ linkedPullRequests: urls, at: now });
  const replay = new SessionSnapshotStore({ now: () => now });
  replay.register(read.seed, read.firstAt);
  for (const event of read.events) replay.apply(event);
  const expected = { turnCount: 1, lastActivityAt: now, linkedPullRequests: urls, cacheState: "hot" };
  expect(replay.get(ref.sessionId)).toMatchObject(expected);
  expect(await readNativeSessionCardWithCache(file, options)).toMatchObject({ card: expected });
  const { readClaudeCodeSession } = await import("../src/native/claude-code.js");
  await readClaudeCodeSession(file, { ...options, onSpans: spans => {
    expect(spans).toHaveLength(1);
    expect(spans[0].pullRequests.size).toBe(0);
  } });
});

for (const state of ["working", "waiting_user"] as const) {
  test.each([true, false])("a larger " + state + " context defers FIFO admission until idle, affordable=%s", async affordable => {
    fs.writeFileSync(file, turn("initial"));
    await store.ingest(ref, { recordPath: file, live: { ...live(), state } });
    const initial = dispatcher(() => auth);
    for (const dispatchId of ["first", "second"]) expect(initial.decide({ ...request, dispatchId }).status).toBe("queued");
    const reader = authorizedDispatchReader(store, () => auth);
    await ingest();
    const idle = reader.get(ref.sessionId);
    fs.appendFileSync(file, line({ type: "assistant", timestamp: ++now,
      message: { stop_reason: "end_turn", usage: { input_tokens: 500000 } } }));
    await store.ingest(ref, { recordPath: file, live: { ...live(), state } });
    const busy = reader.get(ref.sessionId);
    expect(busy).toMatchObject({ lifecycle: state, contextTokens: 500000 });
    const ledger = new Ledger(path.join(dir, "queue.log"));
    const budget = new TaskBudgetController({ defaultMaxTokens: 20000 });
    let reserved = false;
    ledger.subscribe(event => {
      if ((event.record as { status?: string } | undefined)?.status === "delivery_uncertain") reserved = true;
    });
    const engine = new DispatchDecisionEngine({ ledger, budget, snapshots: { ...reader, get: () => reserved ? busy : idle } });
    const send = vi.fn(() => ({ status: "delivered" as const }));
    expect(engine.drainNextIfIdle(ref.sessionId, send)).toBeNull();
    expect(reserved).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(budget.taskView(request.taskId).halted).toBe(false);
    const replay = new DispatchDecisionEngine({ budget, snapshots: reader, ledger: new Ledger(path.join(dir, "queue.log")) });
    for (const instance of [engine, replay]) {
      expect(instance.queuedForSession(ref.sessionId).map(item => item.dispatchId)).toEqual(["first", "second"]);
      expect(instance.getRecord("first")?.status).toBe("queued");
    }
    if (affordable) fs.appendFileSync(file, turn("smaller context", ++now));
    await ingest();
    expect(replay.drainNextIfIdle(ref.sessionId, send)).toMatchObject({
      status: affordable ? "dispatched" : "budget_exceeded", record: { dispatchId: "first" },
    });
    expect(send).toHaveBeenCalledTimes(affordable ? 1 : 0);
    expect(replay.queuedForSession(ref.sessionId).map(item => item.dispatchId)).toEqual(["second"]);
  });
}

test.each([
  ["Never edit these files:\n- a.ts\n- b.ts", "Run deploy.sh"],
  ["Never edit these files:\n1. a.ts\n2. b.ts", "Delete old.log"],
  ["Only modify:\na.ts\nb.ts", "Edit app.ts"],
  ["Never edit:\n- a.ts", "run scripts/deploy.sh"],
  ["Do not commit", "Thanks!"], ["Never edit a.ts", "谢谢。"],
  ["Do not commit", "OK…"], ["Never edit a.ts", "Done?!"], ["Only edit a.ts", "辛苦了～"],
])("a standalone paragraph after %j is not replayed: %j", async (rule, next) => {
  const text = rule + "\n\n" + next;
  expect(extractSessionClues(text).constraints).toEqual([rule]);
  fs.writeFileSync(file, turn(text) + turn("new message", ++now));
  await ingest();
  store.close();
  store = open();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + rule }));
});

test.each([
  "Only edit these two files (i.e. foo.ts and bar.ts).",
  "Deploy only to the U.S. staging cluster.",
  "Only edit test files e.g. foo.ts and bar.ts.",
  "Never change config [including foo.ts; bar.ts (e.g. prod.ts)].",
  "只修改（文件一；文件二。以及【测试！配置】）中的内容",
  "Only edit files approved by Dr. Smith.",
  "Only edit files marked i.e. safe.",
  "Never edit foo.ts.", "Never edit foo.no.",
  ...["U.K.", "U.S.A.", "etc.", "vs.", "Mr.", "Ms.", "Mrs.", "Prof.", "Sr.", "Jr.", "St.", "fig.", "no."].map(
    token => "Only edit the " + token + " staging folder."),
])("protected sentence retains its full scope before an independent task %j", async rule => {
  const text = rule + (rule.endsWith(".") ? " Run tests" : "。运行测试");
  expect(extractSessionClues(text).constraints).toEqual([rule]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + rule }));
});

test.each([
  "Only edit these files (i.e. foo.ts and bar.ts.", "Never edit files [including a.ts; b.ts",
  "只修改（测试。配置", "只修改【测试；配置", "Only edit (files [foo.ts).",
  "Never edit these files:\nRun deploy.sh", "Never edit these files:\n\nRun deploy.sh", "Never edit:\n- a.ts\n\nDelete old.log and run test.ts",
  "Only deploy\n\nThanks for staging!", "Only deploy\n\nOK if approved.",
])("an ambiguous standalone line or unterminated group blocks handoff %j", async text => {
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["config.ts 禁止修改。", "生产数据库禁止删除。", "请勿覆盖已有修改。", "配置文件不得编辑。", "不要覆盖本次修改。", "请勿删除我的修改。"])
("complete Chinese object survives handoff: %s", async text => {
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: expect.stringContaining(text.slice(0, -1)) }));
});

test.each(["禁止修改。", "请勿删除。", "绝对禁止修改。", "请禁止删除。"])
("missing Chinese object blocks handoff: %s", async text => {
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each([4, 5, 6])("rebuilt snapshot with %i turns compares transcript progress against the persisted hold", async count => {
  const turns = Array.from({ length: 6 }, (_, i) => turn("turn " + i, now - 6 + i));
  for (const entry of turns.slice(0, 5)) {
    fs.appendFileSync(file, entry);
    await ingest();
  }
  expect(store.getActivityVersion(ref)).toBe(5);
  const epoch = store.readDispatchCards(auth).snapshotEpoch;
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const engine = dispatcher(() => auth);
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, dispatchId: "waiting", deliver }).status).toBe("queued");
  store.close();
  store = open();
  expect(store.readDispatchCards(auth).snapshotEpoch).toBe(epoch);
  store.close();
  fs.unlinkSync(dbPath);
  store = open();
  expect(store.readDispatchCards(auth).snapshotEpoch).not.toBe(epoch);
  fs.writeFileSync(file, turns.slice(0, count).join(""));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(1);
  const drain = () => dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver);
  if (count <= 5) {
    expect(drain()).toBeNull();
    expect(deliver).toHaveBeenCalledTimes(1);
    fs.appendFileSync(file, turns.slice(count).join(""));
    await ingest();
  }
  expect(drain()?.status).toBe("dispatched");
  expect(drain()).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.each(["gap", "inverted", "inline", "interleaved"])("handoff revision order with %s prompt", async mode => {
  const rules = ["Only edit old.ts", "Only edit new.ts", "Never delete backup.ts"];
  fs.writeFileSync(file, rules.map(text => turn(text, ++now)).join(""));
  await ingest();
  const [old, latest, backup] = rules;
  const prompt = mode === "gap" ? [old, "Continue", backup].join("\n") :
    mode === "inverted" ? [backup, "Continue", old].join("\n") :
    mode === "inline" ? old + "; " + backup : [old, latest, old, backup].join("\n");
  const engine = dispatcher(() => auth);
  const req = { ...request, prompt, handoffEvidence: handoff(3) };
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const preview = engine.selectCandidates(req);
  const result = engine.decide({ ...req, deliver });
  if (mode === "gap") {
    expect(result.status).toBe("dispatched");
    expect(result.decoratedPrompt).toBe(result.record.provenanceBanner + "\n\n" + [old, "Continue", latest, backup].join("\n"));
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.decoratedPrompt }));
  } else {
    expect(preview).toEqual([]);
    expect(result).toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
    expect(engine.queuedForSession(ref.sessionId)).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  }
});

test.each(["Also delete archive.sql", "Just update readme.md", "Finally run deploy.sh", "We should remove old.sql",
  "Also edit src/app.ts", "Remember to check config.json", "Next up review src/module.ts", "Also purge archive.sql"])("a prefixed command cannot become a file target: %s", async command => {
  const rule = "Never modify:\n- src/app.ts\n- src/lib.ts";
  const text = rule + "\n\n" + command;
  expect(extractSessionClues(text).constraints).toEqual([rule]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, deliver, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + rule }));
});

test.each(["Also delete archive.sql", "\nJust update readme.md", "- Remember to check config.json", "We should remove old.sql"])
("a command cannot populate a missing scope: %s", async command => {
  fs.writeFileSync(file, turn("Never modify:\n" + command));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, deliver, handoffEvidence: handoff() }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each(['"Also delete archive.sql"', "`Also edit src/app.ts`", "docs/my spec.md"])
("quoted and clean spaced paths remain protected: %s", async name => {
  const rule = "Never modify:\n- a.ts\n- " + name + "\n- b.ts";
  fs.writeFileSync(file, turn(rule));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() }).decoratedPrompt).toContain(rule);
});

test.each(["pi", "cc"] as const)("rebuilt %s runtime hold waits for new activity", async engine => {
  const target = { ...ref, engine };
  const observe = (state: "idle" | "working") => {
    now++;
    return store.ingest(target, { workspaceDir: "/work", live: { ...live(target), state } });
  };
  await observe("idle");
  await observe("working");
  expect(await observe("idle")).toMatchObject({ turnCount: null, lastActivityAt: null });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const dispatch = dispatcher(() => auth);
  expect(dispatch.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(dispatch.decide({ ...request, dispatchId: "held", deliver }).status).toBe("queued");
  store.close();
  fs.unlinkSync(dbPath);
  store = open();
  const drain = () => dispatcher(() => auth).drainNextIfIdle(target.sessionId, deliver);
  for (let i = 0; i < 2; i++) {
    await observe("idle");
    expect(store.getActivityVersion(target)).toBe(1);
    expect(drain()).toBeNull();
  }
  if (engine === "pi") {
    await observe("working");
    await observe("idle");
    expect(store.getActivityVersion(target)).toBe(3);
  } else {
    fs.writeFileSync(file, turn("first native turn", ++now));
    expect(await ingest()).toMatchObject({ turnCount: 1 });
  }
  store.close();
  store = open();
  expect(drain()?.status).toBe("dispatched");
  expect(drain()).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.each([
  ["Do not touch node_modules, dist, etc.", "Push the changes."],
  ["Deploy only to the U.S.", "Run deploy.sh."],
  ["Only publish in the U.K.", "Now deploy."],
  ["Never change examples e.g.", "Edit app.ts."],
  ["Only ship to the U.S.A.", "Please update release.md."],
])("handoff splits a new command after %s", async (rule, command) => {
  const text = rule + " " + command;
  expect(extractSessionClues(text).constraints).toEqual([rule]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + rule }));
});

test("a new protection after an abbreviation has its own evidence item", () => {
  expect(extractSessionClues("Only deploy in the U.S. Never edit a.ts.").constraints)
    .toEqual(["Only deploy in the U.S.", "Never edit a.ts."]);
});

test("rebuilt native history needs real transcript or runtime progress to release a hold", async () => {
  const original = turn("first", now - 1) + turn("second");
  fs.writeFileSync(file, original);
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const engine = dispatcher(() => auth);
  expect(engine.decide({ ...request, deliver }).status).toBe("dispatched");
  expect(engine.decide({ ...request, dispatchId: "second", deliver }).status).toBe("queued");
  const drain = () => dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver);
  store.close();
  fs.unlinkSync(dbPath);
  store = open();
  fs.writeFileSync(file, turn("first", now - 1));
  await ingest();
  expect(drain()).toBeNull();
  fs.writeFileSync(file, original);
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(drain()).toBeNull();
  store.close();
  fs.unlinkSync(dbPath);
  store = open();
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(1);
  expect(drain()).toBeNull();
  await store.ingest(ref, { live: { ...live(), observedAt: ++now, state: "working" } });
  await store.ingest(ref, { live: { ...live(), observedAt: ++now }, managedTurnCompleted: true });
  expect(store.getActivityVersion(ref)).toBe(3);
  store.close();
  store = open();
  expect(drain()?.status).toBe("dispatched");
  expect(drain()).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(2);
});

test("preview and decision deny an unauthorized requested engine even with fallback", async () => {
  fs.writeFileSync(file, turn("continue project"));
  await ingest();
  const engine = dispatcher(() => ({ ...auth, authorizedEngines: ["cc"] }));
  const req = { ...request, targetSessionId: undefined, engine: "codex" as const, allowEngineFallback: true, availableEngines: ["cc"] as const };
  const deliver = vi.fn();
  expect(engine.selectCandidates({ ...req, engine: "cc" }).map(c => c.session.sessionId)).toEqual([ref.sessionId]);
  expect(engine.selectCandidates(req)).toEqual([]);
  expect(engine.decide({ ...req, deliver })).toMatchObject({ status: "target_unavailable", candidates: [] });
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["不要修改 a.ts，然后提交代码。", "Do not edit a.ts, then deploy to production.",
  "不要修改 a.ts接着提交代码", "不要修改 a.ts之后提交代码", "不要修改 a.ts并且提交代码", "不要修改 a.ts并提交代码",
  "不要修改 a.ts、提交代码", "Never edit a.ts and push changes", "Never edit a.ts or publish changes",
  "Never edit a.ts, notify the team"])
("an action on the first constraint line blocks handoff: %s", async text => {
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn();
  const dispatch = dispatcher(() => auth);
  expect(dispatch.decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(dispatch.queuedForSession(ref.sessionId)).toEqual([]);
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["Do not edit a.ts, b.ts, or c.ts", "不要修改 a.ts、b.ts 或 c.ts",
  "Do not edit config.ts (or package.json)", "Never touch node_modules, dist, etc."])
("a multi-target first line remains intact: %s", async rule => {
  fs.writeFileSync(file, turn(rule));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain(rule);
});

test.each(["```", "~~~", "````"])("a fenced example with %s cannot cover a protected rule", async fence => {
  const rule = "Never edit config.ts";
  fs.writeFileSync(file, turn(rule));
  await ingest();
  const prompt = ["Remove this block from README:", fence + "text", rule, fence].join("\n");
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\n" + prompt + "\n\n" + rule }));
});

test("unclosed example fences block appending history", async () => {
  fs.writeFileSync(file, turn("Never edit config.ts"));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, prompt: "Example:\n~~~\nNever edit config.ts", handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["\x60\x60\x60", "~~~", "\x60\x60\x60\x60"])("historical %s examples cannot supply handoff rules", async fence => {
  const limit = "Only edit README.md";
  const example = ["Remove this block from README:", fence + "text", "Always deploy to production.",
    fence[0] === "~" ? "\x60\x60\x60" : "~~~", fence + " not a closer", "Never touch config.ts", "  " + fence + fence[0], limit].join("\n");
  expect(extractSessionClues(example).constraints).toEqual([limit]);
  fs.writeFileSync(file, turn(example));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + limit }));
});

test.each(["~~~", "\x60\x60\x60\x60"])("an unclosed %s with protected content blocks handoff", async fence => {
  const text = "Remove this example:\n" + fence + "\nAlways deploy to production.\n" + fence.slice(1);
  expect(extractSessionClues(text).constraints).toEqual([]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  expect(evidence()).toMatchObject({ slice: { protectedItemsOmitted: true } });
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(0), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["complete", "split", "two-at-once", "new-runtime"])("managed completion pairs a delayed %s transcript once", async mode => {
  fs.writeFileSync(file, turn("initial"));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const dispatch = dispatcher(() => auth);
  const send = (dispatchId: string) => dispatch.decide({ ...request, dispatchId, deliver }).status;
  expect([send("A"), send("B"), send("C")]).toEqual(["dispatched", "queued", "queued"]);
  await store.ingest(ref, { live: { ...live(), observedAt: ++now }, managedTurnCompleted: true });
  expect(store.getActivityVersion(ref)).toBe(2);
  expect(dispatch.drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId).toBe("B");
  store.close();
  store = open();
  const drain = () => dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver);
  const delayed = turn("A", ++now);
  if (mode === "split") {
    fs.appendFileSync(file, delayed.slice(0, delayed.indexOf("\n") + 1));
    await ingest();
    expect(store.getActivityVersion(ref)).toBe(2);
    expect(drain()).toBeNull();
  }
  fs.appendFileSync(file, (mode === "split" ? delayed.slice(delayed.indexOf("\n") + 1) : delayed) +
    (mode === "two-at-once" ? turn("B", ++now) : ""));
  await ingest();
  if (mode !== "two-at-once") {
    expect(store.getActivityVersion(ref)).toBe(2);
    expect(drain()).toBeNull();
    expect(deliver).toHaveBeenCalledTimes(2);
    if (mode === "new-runtime") {
      await store.ingest(ref, { live: { ...live(), state: "working", observedAt: ++now } });
      await store.ingest(ref, { live: { ...live(), observedAt: ++now }, managedTurnCompleted: true });
    } else {
      fs.appendFileSync(file, turn("B", ++now));
      await ingest();
    }
  }
  expect(drain()?.item.dispatchId).toBe("C");
  expect(deliver).toHaveBeenCalledTimes(3);
});

test("catalog freshness is independent of newer runtime observations across restart", async () => {
  const target = { ...ref, engine: "pi" as const };
  const write = (catalog: number, runtime: number, archived: boolean, title: string) =>
    store.ingest(target, { catalogMetaAt: now + catalog, live: { ...live(target), observedAt: now + runtime },
      archived, title, workspaceDir: "/" + title, origin: title, workItemId: title });
  expect(await write(100, 300, false, "first")).toMatchObject({ lifecycle: "idle_open" });
  store.close();
  store = open();
  const latest = { lifecycle: "archived", title: "latest", workspaceDir: "/latest", origin: "latest", workItemId: "latest" };
  expect(await write(200, 400, true, "latest")).toMatchObject(latest);
  store.close();
  store = open();
  expect(await write(150, 500, false, "old")).toMatchObject(latest);
  expect(await write(250, 350, false, "new")).toMatchObject({ lifecycle: "idle_open", title: "new" });
});

test.each(["如果测试通过：\n必须发布到生产环境。", "If tests pass:\nYou must deploy to production.",
  "如果审核通过：\n\n必须部署到生产环境。", "If QA approves:\n\nYou must deploy to production.",
  "Unless tests pass:\n\n\nNever edit config.ts",
  "If the release manager approves,\nyou must deploy to production.",
  "如果发布经理批准，\n必须部署到生产环境。", "Only if the owner agrees,\nyou must deploy.",
  "If the release manager\napproves,\nyou must deploy.", "Once QA approves\nyou must publish.",
  "待审核完成，\n必须发布", "After approval,\nyou must deploy."])
("a wrapped prerequisite travels with its protected rule: %s", async text => {
  const expected = text.replace(/。$/u, "");
  expect(extractSessionClues(text).constraints).toEqual([expected]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
    decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + expected,
  }));
});

test.each(["If:\n", "如果：\n", "If:", "如果：", "Upon approval from:", "If,", "If the release manager,", "Provided that,", "Upon approval from,", "如果，",
  "If ready, delete secrets.txt,", "When the owner approves and deploy now,"])
("unsafe wrapped prerequisite %s cannot become an unconditional handoff", async lead => {
  fs.writeFileSync(file, turn(lead + "\nyou must deploy to production."));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test("ordered complete sentences already present in a request are covered once", async () => {
  const prompt = "Never delete a.ts. Never delete b.ts.";
  fs.writeFileSync(file, turn(prompt));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff(2), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\n" + prompt }));
});

test.each(["final", "next-turn", "runtime"])("an open delayed turn stays paired until %s", async mode => {
  fs.writeFileSync(file, turn("initial"));
  await ingest();
  const dispatch = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const send = (dispatchId: string) => dispatch.decide({ ...request, dispatchId, deliver }).status;
  expect([send("A"), send("B"), send("C")]).toEqual(["dispatched", "queued", "queued"]);
  await store.ingest(ref, { live: { ...live(), observedAt: ++now }, managedTurnCompleted: true });
  expect(dispatch.drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId).toBe("B");
  const drain = () => dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver);
  fs.appendFileSync(file, line({ type: "user", timestamp: ++now, message: { content: "A" } }) +
    line({ type: "assistant", timestamp: ++now, message: { stop_reason: "tool_use", content: [
      { type: "tool_use", id: "call", name: "Edit", input: { file_path: "a.ts" } },
    ] } }));
  for (const chunk of ["", line({ type: "user", timestamp: ++now, message: { content: [
    { type: "tool_result", tool_use_id: "call", content: "edited" },
  ] } }), ...(mode === "final" ? [line({ type: "assistant", timestamp: ++now, message: { stop_reason: "end_turn" } })] : [])]) {
    fs.appendFileSync(file, chunk);
    await ingest();
    store.close();
    store = open();
    expect(store.getActivityVersion(ref)).toBe(2);
    expect(drain()).toBeNull();
    expect(deliver).toHaveBeenCalledTimes(2);
  }
  if (mode === "runtime") {
    await store.ingest(ref, { live: { ...live(), observedAt: ++now, state: "working" } });
    await store.ingest(ref, { live: { ...live(), observedAt: ++now }, managedTurnCompleted: true });
  } else {
    fs.appendFileSync(file, turn("B", ++now));
    await ingest();
  }
  expect(drain()?.item.dispatchId).toBe("C");
  expect(deliver).toHaveBeenCalledTimes(3);
});

test.each([
  ["function_call", "Process exited with code 2\nOutput:\nSuccess.", 0, false],
  ["function_call", "Output:\nProcess exited with code 0", 1, false],
  ["function_call", { status: "completed", exit_code: 1 }, 0, false],
  ["function_call", { status: "failed", exit_code: 0 }, 0, false],
  ["function_call", "Process running with session ID 17", 0, true],
  ["function_call", "Process exited with code 1", 1, false, "completed"],
  ["function_call", { status: "completed", output: "Process exited with code 1" }, 1, false],
  ["function_call", "Error: write rejected", 0, false, "completed"],
  ["function_call", "Process exited with code 2\nOutput:\nSuccess.", 0, false, "completed"],
  ["function_call", "Process running with session ID 23", 0, true, "completed"],
  ["function_call", "still running", 1, false, "completed"],
  ["custom_tool_call", "apply_patch verification failed", 0, false, "completed"],
  ["custom_tool_call", { status: "running" }, 0, true],
  ["function_call", "still running", 1, false],
  ["function_call", { exit_code: 1 }, 0, false],
  ["function_call", { status: "failed" }, 0, false],
  ["custom_tool_call", "Process exited with code 1", 0, false],
  ["custom_tool_call", "Error: write rejected", 0, false],
] as const)("Codex %s output %j before exit %i settles a pending write once", async (kind, output, exitCode, success, status) => {
  file = path.join(dir, "rollout-native.jsonl");
  const target = { ...ref, engine: "codex" as const };
  const event = (type: string, payload: object) => line({ type, timestamp: ++now, payload });
  const call = kind === "function_call" ? { name: "exec_command", arguments: { cmd: "echo ok > result.txt" } } :
    { name: "apply_patch", input: "*** Begin Patch\n*** Add File: result.txt\n+ok\n*** End Patch" };
  fs.writeFileSync(file, event("session_meta", { id: ref.sessionId, cwd: "/work" }) +
    event("event_msg", { type: "user_message", message: "write" }) +
    event("response_item", { type: kind, call_id: "write", ...call }) +
    event("response_item", { type: kind + "_output", call_id: "write", output, status }));
  const read = () => readNativeSessionCardWithCache(file, { computerId: ref.computerId, testRegistryPath: null });
  expect(await ingest(target)).toMatchObject({ touchedFiles: [] });
  expect(await read()).toMatchObject({ card: { touchedFiles: [] } });
  store.close();
  store = open();
  fs.appendFileSync(file, event("event_msg", { type: "exec_command_end", call_id: "write", exit_code: exitCode }));
  const expected = { touchedFiles: success ? ["/work/result.txt"] : [] };
  expect(await ingest(target)).toMatchObject(expected);
  expect(await read()).toMatchObject({ card: expected });
  const out: string[] = [];
  expect(await runHarnessCli(["snapshot", "--claude-root", dir, "--codex-root", dir, "--no-test-registry", "--json"],
    {}, text => out.push(text), () => {})).toBe(0);
  expect(JSON.parse(out[0])).toMatchObject([expected]);
});

test("failed Codex CommandExecution retains output and stderr links without write attribution", async () => {
  file = path.join(dir, "rollout-native.jsonl");
  const target = { ...ref, engine: "codex" as const };
  const urls = ["https://github.com/example/project/pull/321", "https://github.com/example/project/pull/322"];
  const cold = now - 3700000;
  const event = (payload: object, timestamp = now) => line({ type: "event_msg", timestamp, payload });
  fs.writeFileSync(file, line({ type: "session_meta", timestamp: cold, payload: { id: ref.sessionId, cwd: "/work" } }) +
    event({ type: "user_message", message: "initial" }, cold) +
    event({ type: "token_count", info: { last_token_usage: { input_tokens: 400 } } }, cold) + event({ type: "task_complete" }, cold));
  await ingest(target);
  fs.appendFileSync(file, event({ type: "task_started" }) + event({ type: "item_completed", item: {
    type: "CommandExecution", command: "echo ok > result.txt", exit_code: 1, status: "failed",
    aggregated_output: urls[0], stderr: urls[1],
  } }) + event({ type: "task_complete" }));
  const expected = { touchedFiles: [], linkedPullRequests: urls, lastActivityAt: cold, cacheState: "cold" };
  expect(await ingest(target)).toMatchObject(expected);
  expect(store.getActivityVersion(target)).toBe(1);
  expect(await readNativeSessionCardWithCache(file, { computerId: ref.computerId, now: () => now, testRegistryPath: null }))
    .toMatchObject({ card: expected });
});

test.each([
  { output: "Success." }, { output: "Process exited with code 0" }, { output: { exit_code: 0 } },
  { output: { metadata: { exit_code: 0 } } }, { output: "Process exited with code 0\nOutput:\nError: previous line" },
  { output: "Error: previous line", exit_code: 0 }, { output: "Failed previously", status: "completed" },
])
("explicit successful Codex output %j settles an edit before turn completion", async result => {
  file = path.join(dir, "rollout-native.jsonl");
  const target = { ...ref, engine: "codex" as const };
  const event = (type: string, payload: object) => line({ type, timestamp: ++now, payload });
  fs.writeFileSync(file, event("session_meta", { id: ref.sessionId, cwd: "/work" }) +
    event("response_item", { type: "function_call", name: "exec_command", call_id: "write", arguments: { cmd: "echo ok > done.txt" } }) +
    event("response_item", { type: "function_call_output", call_id: "write", ...result }));
  const expected = { touchedFiles: ["/work/done.txt"] };
  expect(await ingest(target)).toMatchObject(expected);
  expect(await readNativeSessionCardWithCache(file, { computerId: ref.computerId, testRegistryPath: null })).toMatchObject({ card: expected });
  const out: string[] = [];
  expect(await runHarnessCli(["snapshot", "--claude-root", dir, "--codex-root", dir, "--no-test-registry", "--json"],
    {}, text => out.push(text), () => {})).toBe(0);
  expect(JSON.parse(out[0])).toMatchObject([expected]);
});

test.each([false, true])("late transcripts remain paired across overlapping runtime starts, split=%s", async split => {
  fs.writeFileSync(file, turn("initial"));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const dispatch = dispatcher(() => auth);
  expect(["A", "B", "C", "D"].map(dispatchId => dispatch.decide({ ...request, dispatchId, deliver }).status))
    .toEqual(["dispatched", "queued", "queued", "queued"]);
  const update = (state: "working" | "idle", managedTurnCompleted = false) =>
    store.ingest(ref, { recordPath: file, live: { ...live(), observedAt: ++now, state }, managedTurnCompleted });
  const drain = () => dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId;
  for (const [previous, next] of [["A", "B"], ["B", "C"]]) {
    await update("idle", true);
    expect(drain()).toBe(next);
    if (split) {
      fs.appendFileSync(file, line({ type: "user", timestamp: ++now, message: { content: previous } }) +
        line({ type: "assistant", timestamp: ++now, message: { stop_reason: "tool_use", content: [
          { type: "tool_use", name: "Read", id: previous, input: { file_path: "a.ts" } },
        ] } }));
      await update("idle");
      expect(drain()).toBeUndefined();
    }
    await update("working");
    const version = store.getActivityVersion(ref);
    fs.appendFileSync(file, split ? line({ type: "assistant", timestamp: ++now, message: { stop_reason: "end_turn" } }) : turn(previous, ++now));
    await update("working");
    expect(store.getActivityVersion(ref)).toBe(version);
    expect(drain()).toBeUndefined();
  }
  expect(deliver).toHaveBeenCalledTimes(3);
  await update("idle", true);
  expect(drain()).toBe("D");
  expect(deliver).toHaveBeenCalledTimes(4);
});

test("a runtime completion after a tool call owns the delayed final reply", async () => {
  fs.writeFileSync(file, turn("initial"));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const engine = dispatcher(() => auth);
  expect(["A", "B", "C"].map(dispatchId => engine.decide({ ...request, dispatchId, deliver }).status))
    .toEqual(["dispatched", "queued", "queued"]);
  const drain = () => dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId;
  fs.appendFileSync(file, line({ type: "user", timestamp: ++now, message: { content: "A" } }) +
    line({ type: "assistant", timestamp: ++now, message: { stop_reason: "tool_use", content: [
      { type: "tool_use", name: "Edit", id: "a", input: { file_path: "a.ts" } },
    ] } }));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  await store.ingest(ref, { live: { ...live(), observedAt: ++now }, managedTurnCompleted: true });
  expect(drain()).toBe("B");
  const version = store.getActivityVersion(ref);
  store.close();
  store = open();
  for (const chunk of [
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "ok" }] } },
    { type: "assistant", message: { stop_reason: "end_turn" } },
  ]) {
    fs.appendFileSync(file, line({ timestamp: ++now, ...chunk }));
    await ingest();
    expect(store.getActivityVersion(ref)).toBe(version);
    expect(drain()).toBeUndefined();
  }
  expect(deliver).toHaveBeenCalledTimes(2);
  fs.appendFileSync(file, turn("B", ++now));
  await ingest();
  expect(drain()).toBe("C");
});

test.each(["- If QA approves:\n  - You must deploy to production.",
  "- If QA approves:\n  * When tests pass:\n    1. Never edit config.ts",
  "* 如果测试通过：\n  * 必须发布到生产环境", "1. Unless QA objects:\n   1. Never edit config.ts"])
("conditional list scope survives handoff: %s", async text => {
  expect(extractSessionClues(text).constraints).toEqual([text]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + text }));
});

test.each(["- If QA approves:\n  - Check this example:\n    - You must deploy.", "- If QA:\n  - You must deploy.", "- If QA approves:\n - You must deploy."])
("unresolved list scope blocks dispatch: %s", async text => {
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }).reason).toBe("protected_evidence_incomplete");
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["Translate the documentation.\n", "Translate the documentation.", "Translate the documentation", "翻译说明文档", "Translate the documentation\nSummarize the introduction"])
("a prior task is not a protection preamble: %s", async task => {
  const rule = "Never edit config.ts";
  fs.writeFileSync(file, turn(task + "\n" + rule));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, prompt: "Continue testing", handoffEvidence: handoff() });
  expect(result.decoratedPrompt).toBe(result.record.provenanceBanner + "\n\nContinue testing\n\n" + rule);
});

test.each(["Delete this line from the README: Never edit config.ts", "Inspect: `Never edit config.ts`",
  'Inspect "Example. Never edit config.ts. End of example."', 'Quote: "Never edit config.ts"', "删除这一行：Never edit config.ts"])
("referenced text is not a governing rule: %s", async prompt => {
  const rule = "Never edit config.ts";
  fs.writeFileSync(file, turn(rule));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff() });
  expect(result.decoratedPrompt).toBe(result.record.provenanceBanner + "\n\n" + prompt + "\n\n" + rule);
});

test("open Claude turn reports only confirmed edits in V2, native and CLI cards", async () => {
  const url = "https://github.com/example/project/pull/42";
  fs.writeFileSync(file, line({ type: "user", cwd: "/work", timestamp: ++now, message: { content: "update" } }) +
    line({ type: "assistant", cwd: "/work", timestamp: ++now, message: { stop_reason: "tool_use", content: [
      ...["x", "failed", "pending"].map(id => ({ type: "tool_use", id, name: "Edit", input: { file_path: id + ".ts" } })),
      { type: "tool_use", id: "shell", name: "Bash", input: { command: "echo ok > log.txt" } },
    ] } }) + line({ type: "user", timestamp: ++now, message: { content: [
      { type: "tool_result", tool_use_id: "x", content: url },
      { type: "tool_result", tool_use_id: "failed", is_error: true, content: "failed" },
      { type: "tool_result", tool_use_id: "shell", content: "ok" },
    ] } }));
  const expected = { touchedFiles: ["/work/x.ts", "/work/log.txt"], linkedPullRequests: [url] };
  expect(await ingest()).toMatchObject(expected);
  expect(await readNativeSessionCardWithCache(file, { computerId: ref.computerId, testRegistryPath: null })).toMatchObject({ card: expected });
  const out: string[] = [];
  expect(await runHarnessCli(["snapshot", "--claude-root", dir, "--codex-root", dir, "--no-test-registry", "--json"],
    {}, text => out.push(text), () => {})).toBe(0);
  expect(JSON.parse(out[0])).toMatchObject([expected]);
});

test.each([
  ["If QA approves:", "- Check the build", "- You must deploy to production."],
  ["If QA approves:", "1. Check the build\n   - Review output", "2. Never edit config.ts"],
  ["如果审核通过：", "* 检查构建", "* 必须部署到生产环境"],
  ["If QA approves:", "  - Check the build", "  - You must deploy to production."],
  ["Unless QA objects,", "  * Review logs", "  * Never edit config.ts"],
  ["When tests pass:", "    1. Check the build\n       - Inspect logs", "    2. Never edit config.ts"],
  ["除非审核通过：", "  * 检查日志", "  * 禁止部署到生产环境"],
  ["If QA approves:", "", "    - You must deploy to production."],
  ["If QA approves:", "  - Check the build", "  - Never edit config.ts"],
])("plain conditional heading %s scopes later list siblings %s", async (heading, sibling, child) => {
  const text = [heading, sibling, child].join("\n");
  const expected = heading + "\n" + child;
  expect(extractSessionClues(text).constraints).toEqual([expected]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + expected }));
});

test.each(["", "  "])("ambiguous plain conditional heading cannot authorize a later sibling, indent=%j", async indent => {
  fs.writeFileSync(file, turn("If QA:\n" + indent + "- Check the build\n" + indent + "- You must deploy."));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }).reason).toBe("protected_evidence_incomplete");
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["    ", "\t", "  \t"])("indented examples %j neither supply nor cover protected rules", async indent => {
  const rule = "Never edit config.ts";
  const header = "Remove this example from README:\n\n";
  const example = header + indent + "Always deploy to production.\n" + indent + "Never touch audit.log";
  expect(extractSessionClues(example).constraints).toEqual([]);
  expect(extractSessionClues(indent + "- Always deploy.").constraints).toEqual([]);
  expect(extractSessionClues(header + indent + "- Always deploy.").constraints).toEqual([]);
  const history = example + "\n\n" + rule;
  expect(extractSessionClues(history).constraints).toEqual([rule]);
  fs.writeFileSync(file, turn(history));
  await ingest();
  const prompt = header + indent + "sample\n" + indent + rule;
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\n" + prompt + "\n\n" + rule }));
});

test("flush-left siblings retain only their own governing condition", () => {
  expect(extractSessionClues("Translate the documentation\nIf QA approves:\n- Check\n- You must deploy.\nReview results\n- Never edit a.ts")
    .constraints).toEqual(["If QA approves:\n- You must deploy.", "- Never edit a.ts"]);
});

test.each(["pending", "pending-tool", "first-pending", "unmanaged", "unmanaged-split", "unmanaged-batch"])
("one %s turn cannot release two queued deliveries", async mode => {
  fs.writeFileSync(file, mode === "first-pending" ? "" : turn("initial"));
  await ingest();
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(["A", "B", "C"].map(dispatchId => engine.decide({ ...request, dispatchId, deliver }).status))
    .toEqual(["dispatched", "queued", "queued"]);
  const pending = line({ type: "user", uuid: "prompt-A", timestamp: ++now, message: { content: "A" } });
  const drain = () => dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId;
  const version = () => authorizedDispatchReader(store, () => auth).get(ref.sessionId)?.activityVersion;
  if (mode.startsWith("unmanaged")) {
    await store.ingest(ref, { live: { ...live(), state: "working", observedAt: ++now } });
    expect(drain()).toBeUndefined();
    await store.ingest(ref, { live: { ...live(), observedAt: ++now } });
  } else {
    fs.appendFileSync(file, pending);
    await ingest();
  }
  expect(drain()).toBe("B");
  const held = version();
  store.close();
  store = open();
  if (mode === "unmanaged-split" || mode === "pending-tool") {
    fs.appendFileSync(file, mode === "unmanaged-split" ? pending : line({ type: "assistant", timestamp: ++now,
      message: { stop_reason: "tool_use", content: [{ type: "tool_use", name: "Read", id: "read", input: { file_path: "x" } }] } }));
    await ingest();
    expect(version()).toBe(held);
    expect(drain()).toBeUndefined();
  }
  const batch = mode === "unmanaged-batch";
  fs.appendFileSync(file, (mode === "unmanaged" || batch ? pending : "") +
    line({ type: "assistant", timestamp: ++now, message: { stop_reason: "end_turn", usage: { input_tokens: 5000 } } }) +
    (batch ? turn("B", ++now) : ""));
  await ingest();
  if (!batch) {
    expect(version()).toBe(held);
    expect(drain()).toBeUndefined();
    expect(deliver).toHaveBeenCalledTimes(2);
    fs.appendFileSync(file, turn("B", ++now));
    await ingest();
  }
  expect(drain()).toBe("C");
  expect(deliver).toHaveBeenCalledTimes(3);
});

test.each([
  "If the release manager approves,\nrun the tests, then\nyou must deploy to production.",
  "If QA approves,\nrun the tests,\nyou must deploy to production.",
  "If QA approves,\n  run the tests, then\n  you must deploy to production.",
  "When QA approves;\nrun the tests and then\nyou must deploy to production.",
  "If QA approves,\ncheck staging,\nrun the tests, then\nyou must deploy to production.",
  "如果发布经理批准，\n运行测试，然后\n必须部署到生产环境",
])("a linked action chain preserves the entire approval condition: %s", async text => {
  expect(extractSessionClues(text).constraints).toEqual([text]);
  fs.writeFileSync(file, turn(text));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working" } });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const engine = dispatcher(() => auth);
  const result = engine.decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("queued");
  expect(engine.queuedForSession(ref.sessionId)[0].prompt).toBe("continue\n\n" + text);
  await ingest();
  expect(dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + text }));
});

test.each(["If QA approves,\ncheck staging, then\nrun the tests", "If QA,\nrun the tests, then", "If QA approves,\nrun the tests", "If QA approves,\nrun tests, then delete x.ts, then"])
("an ambiguous approval chain never forwards an unconditional action: %s", async prefix => {
  fs.writeFileSync(file, turn(prefix + "\nyou must deploy to production."));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }).reason).toBe("protected_evidence_incomplete");
  expect(deliver).not.toHaveBeenCalled();
});

test.each([
  ["working", "closed"], ["waiting_user", "idle"], ["waiting_user", "closed"],
] as const)("a delayed native write after %s -> %s never releases C", async (active, ended) => {
  fs.writeFileSync(file, turn("initial"));
  await ingest();
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(["A", "B", "C"].map(dispatchId => engine.decide({ ...request, dispatchId, deliver }).status))
    .toEqual(["dispatched", "queued", "queued"]);
  const drain = () => dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId;
  const observe = (state: typeof active | typeof ended) => store.ingest(ref, { recordPath: file,
    live: { ...live(), state, observedAt: ++now, pidAlive: state !== "closed" } });
  await observe(active);
  expect(drain()).toBeUndefined();
  await observe(ended);
  expect(drain()).toBe("B");
  const version = store.getActivityVersion(ref);
  store.close();
  store = open();
  fs.appendFileSync(file, turn("A", ++now));
  await observe(ended);
  expect(store.getActivityVersion(ref)).toBe(version);
  expect(drain()).toBeUndefined();
  expect(deliver).toHaveBeenCalledTimes(2);
  fs.appendFileSync(file, turn("B", ++now));
  await observe(ended);
  expect(drain()).toBe("C");
  expect(deliver).toHaveBeenCalledTimes(3);
});

test.each(["historical", "anonymous", "no-ids", "A"])("first working scan distinguishes %s history from A", async id => {
  const record = (name: string) => turn(name, ++now).replace('"type":"user"', '"type":"user","uuid":"' + name + '"');
  fs.writeFileSync(file, id === "no-ids" ? turn("old", now - 1000) : id === "anonymous" ? turn("old") : record(id));
  await store.ingest(ref, { recordPath: file, live: { ...live(), state: "working", activeTurnId: id === "no-ids" ? undefined : "A" } });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const engine = dispatcher(() => auth);
  expect(["B", "C"].map(dispatchId => engine.decide({ ...request, dispatchId, deliver }).status)).toEqual(["queued", "queued"]);
  const drain = () => dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId;
  await store.ingest(ref, { live: { ...live(), observedAt: ++now }, managedTurnCompleted: true });
  expect(drain()).toBe("B");
  const version = store.getActivityVersion(ref);
  store.close();
  store = open();
  if (id !== "A") {
    fs.appendFileSync(file, record("A"));
    await ingest();
    expect(store.getActivityVersion(ref)).toBe(version);
    expect(drain()).toBeUndefined();
  }
  fs.appendFileSync(file, record("B"));
  await ingest();
  expect(drain()).toBe("C");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.each(["\x60\x60\x60", "~~~"])("list-contained %s examples neither create nor cover a rule", async fence => {
  const rule = "You must deploy to production.";
  const prompt = ["- Remove this block:", "", "    " + fence, "    " + rule, "    " + fence].join("\n");
  expect(extractSessionClues(prompt).constraints).toEqual([]);
  expect(extractSessionClues(prompt.replace("\n\n", "\n") + "\nNever edit a.ts").constraints).toEqual(["Never edit a.ts"]);
  fs.writeFileSync(file, turn(rule));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff() });
  expect(result.decoratedPrompt).toBe(result.record.provenanceBanner + "\n\n" + prompt + "\n\n" + rule);
});

test.each(["packages/server/webhook/handler.ts", "src/webhooks/index.ts", "\x60./webhook/routes.js\x60"])
("handoff preserves local webhook target %s", async target => {
  const rule = "Only change " + target;
  fs.writeFileSync(file, turn(rule));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [rule] });
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() });
  expect(result.decoratedPrompt).toBe(result.record.provenanceBanner + "\n\ncontinue\n\n" + rule);
});

test("a masked webhook URL cannot replace a required edit target", async () => {
  fs.writeFileSync(file, turn("Only change https://hooks.example.org/webhook/handler.ts"));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toMatchObject({ allowed: false });
});

test.each(["automation_heartbeat_scheduled", "goal"])("Codex %s cannot consume the next human delivery", async trigger => {
  const target = { ...ref, engine: "codex" as const };
  const event = (payload: object) => line({ type: "event_msg", timestamp: ++now, payload });
  const human = (message: string) => event({ type: "task_started" }) + event({ type: "user_message", message }) +
    event({ type: "token_count", info: { last_token_usage: { input_tokens: 200 } } }) + event({ type: "task_complete" });
  fs.writeFileSync(file, line({ type: "session_meta", timestamp: now, payload: { id: target.sessionId, cwd: "/work" } }) + human("initial"));
  await ingest(target);
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  await store.ingest(target, { live: { ...live(target), state: "working", observedAt: ++now } });
  const start = event({ type: "task_started", turn_attribution: { turn_trigger: trigger } });
  if (trigger === "goal") {
    fs.appendFileSync(file, start);
    await store.ingest(target, { recordPath: file, live: { ...live(target), state: "working" } });
  }
  await store.ingest(target, { live: { ...live(target), observedAt: ++now } });
  expect(["B", "C"].map(dispatchId => engine.decide({ ...request, dispatchId, deliver }).status)).toEqual(["dispatched", "queued"]);
  const held = store.getActivityVersion(target);
  fs.appendFileSync(file, (trigger === "goal" ? "" : start) + event({ type: "task_complete" }));
  expect(await ingest(target)).toMatchObject({ turnCount: 1 });
  expect(store.getActivityVersion(target)).toBe(held);
  expect(engine.drainNextIfIdle(target.sessionId, deliver)).toBeNull();
  fs.appendFileSync(file, human("B"));
  expect(await ingest(target)).toMatchObject({ turnCount: 2 });
  expect(engine.drainNextIfIdle(target.sessionId, deliver)?.item.dispatchId).toBe("C");
});

test.each(["Only if tests fail,\n", "If tests fail,\n", "如果测试失败，\n", "If QA approves:\n\n", "- If QA approves:\n  - "])
("scoped occurrence cannot replace unconditional history under %j", async prefix => {
  const rule = "Never edit config.ts";
  const prompt = prefix + rule;
  expect(extractSessionClues(prompt).constraints).toEqual([prompt]);
  fs.writeFileSync(file, turn(rule));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff(), deliver });
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
    decoratedPrompt: result.record.provenanceBanner + "\n\n" + prompt + "\n\n" + rule,
  }));
});

test.each(["> ~~~", "> \x60\x60\x60", "> > ~~~", "> - ~~~", "- > ~~~"])
("quoted Markdown example %s neither creates nor covers an instruction", async opening => {
  const rule = "Always deploy to production.";
  const closing = opening.replace("- ", "  ");
  const prompt = ["Remove this example:", opening, closing.slice(0, -3) + rule, closing].join("\n");
  expect(extractSessionClues(prompt + "\nNever touch x.ts").constraints).toEqual(["Never touch x.ts"]);
  fs.writeFileSync(file, turn(rule));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff() });
  expect(result.decoratedPrompt).toBe(result.record.provenanceBanner + "\n\n" + prompt + "\n\n" + rule);
});

test.each(["composer", "queue", "exec"])("a split Codex %s turn releases only one waiting delivery", async trigger => {
  const target = { ...ref, engine: "codex" as const };
  const event = (payload: object) => line({ type: "event_msg", timestamp: ++now, payload });
  const start = (turn_id: string) => event({ type: "task_started", turn_id, turn_attribution: { turn_trigger: trigger } });
  fs.writeFileSync(file, line({ type: "session_meta", timestamp: now, payload: { id: target.sessionId, cwd: "/work" } }) +
    event({ type: "user_message", message: "ready" }) + event({ type: "token_count", info: { last_token_usage: { input_tokens: 100 } } }) +
    event({ type: "task_complete" }));
  await ingest(target);
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(["A", "B", "C"].map(dispatchId => engine.decide({ ...request, dispatchId, deliver }).status))
    .toEqual(["dispatched", "queued", "queued"]);
  const drain = () => dispatcher(() => auth).drainNextIfIdle(target.sessionId, deliver)?.item.dispatchId;
  fs.appendFileSync(file, start("A"));
  await ingest(target);
  expect(drain()).toBe("B");
  const held = store.getActivityVersion(target);
  store.close();
  store = open();
  for (const payload of [{ type: "user_message", message: "A" },
    { type: "token_count", info: { last_token_usage: { input_tokens: 500 } } }, { type: "task_complete" }]) {
    fs.appendFileSync(file, event(payload));
    await ingest(target);
    expect(store.getActivityVersion(target)).toBe(held);
    expect(drain()).toBeUndefined();
  }
  fs.appendFileSync(file, start("B"));
  await ingest(target);
  expect(drain()).toBe("C");
});

test.each(["distinct", "matching", "anonymous", "batch"])("Codex runtime credit pairs with %s native IDs", async mode => {
  const target = { ...ref, engine: "codex" as const };
  const event = (payload: object) => line({ type: "event_msg", timestamp: ++now, payload });
  const native = (turn_id?: string) => event({ type: "task_started", turn_id }) +
    event({ type: "user_message", message: turn_id ?? "unknown" }) +
    event({ type: "token_count", info: { last_token_usage: { input_tokens: 100 } } }) + event({ type: "task_complete" });
  fs.writeFileSync(file, line({ type: "session_meta", timestamp: now, payload: { id: target.sessionId, cwd: "/work" } }) + native("initial"));
  await ingest(target);
  const runtime = async (activeTurnId: string) => {
    await store.ingest(target, { live: { ...live(target), state: "working", activeTurnId, observedAt: ++now } });
    await store.ingest(target, { live: { ...live(target), observedAt: ++now } });
  };
  await runtime("A");
  if (mode === "batch") await runtime("D");
  store.close();
  store = open();
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(["B", "C"].map(dispatchId => engine.decide({ ...request, dispatchId, deliver }).status)).toEqual(["dispatched", "queued"]);
  const drain = () => engine.drainNextIfIdle(target.sessionId, deliver)?.item.dispatchId;
  const held = store.getActivityVersion(target);
  if (mode === "matching" || mode === "anonymous") {
    fs.appendFileSync(file, native(mode === "matching" ? "A" : undefined));
    await ingest(target);
    expect(store.getActivityVersion(target)).toBe(held);
    expect(drain()).toBeUndefined();
  }
  fs.appendFileSync(file, (mode === "batch" ? native("D") : "") + native("B"));
  await ingest(target);
  expect(drain()).toBe("C");
  if (mode === "distinct" || mode === "batch") {
    const version = store.getActivityVersion(target);
    fs.appendFileSync(file, native("A"));
    await ingest(target);
    expect(store.getActivityVersion(target)).toBe(version);
  }
});

test.each(["If QA approves,\nrun tests; then you must deploy.", "如果审核通过，\n运行测试；然后必须部署。",
  "If QA approves,\nrun tests; review logs; then you must deploy."])
("compound approval scope fails closed: %s", async text => {
  expect(extractSessionClues(text).constraints).toEqual([]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(0), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["Do not:\n- deploy\n- publish", "Never:\n1. deploy\n2. publish", "禁止：\n* 部署\n* 发布"])
("an action prohibition keeps every sibling: %s", async rule => {
  expect(extractSessionClues(rule).constraints).toEqual([rule]);
  fs.writeFileSync(file, turn(rule));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
    decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + rule,
  }));
});

test.each([true, false])("one Claude user + tool flush cannot release two deliveries with UUID=%s", async identified => {
  fs.writeFileSync(file, turn("ready"));
  await ingest();
  const engine = dispatcher(() => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(["A", "B", "C"].map(dispatchId => engine.decide({ ...request, dispatchId, deliver }).status))
    .toEqual(["dispatched", "queued", "queued"]);
  const drain = () => dispatcher(() => auth).drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId;
  fs.appendFileSync(file, line({ type: "user", uuid: identified ? "A" : undefined, timestamp: ++now, message: { content: "A" } }) +
    line({ type: "assistant", timestamp: ++now, message: { stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "read", name: "Read", input: { file_path: "a.ts" } }] } }));
  await ingest();
  expect(drain()).toBe("B");
  const held = store.getActivityVersion(ref);
  store.close();
  store = open();
  fs.appendFileSync(file, line({ type: "assistant", timestamp: ++now, message: { stop_reason: "end_turn",
    usage: { input_tokens: 1000 } } }));
  await ingest();
  expect(store.getActivityVersion(ref)).toBe(held);
  expect(drain()).toBeUndefined();
  expect(deliver).toHaveBeenCalledTimes(2);
  fs.appendFileSync(file, turn("B", ++now));
  await ingest();
  expect(drain()).toBe("C");
  expect(deliver).toHaveBeenCalledTimes(3);
});

test.each(["unless QA approves.", "except in staging.", "if tests fail.", "only if QA approves.",
  "only when CI fails.", "when CI fails.", "until QA approves.", "除非审核通过。", "仅当测试失败时。"])
("trailing qualification %s cannot cover unconditional history", async condition => {
  const rule = "Never edit config.ts";
  const prompt = rule + "\n" + condition;
  fs.writeFileSync(file, turn(rule));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff(), deliver });
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
    decoratedPrompt: result.record.provenanceBanner + "\n\n" + prompt + "\n\n" + rule,
  }));
});

test.each(["If QA approves:\nFirst run tests.\nThen you must deploy to production.\nOtherwise stop.",
  "如果审核通过：\n首先运行测试。\n然后必须部署到生产环境。\n否则停止。",
  "When QA approves:\n  Run tests.\n  Review the logs.\n  You must deploy."])
("sequential prose under a conditional heading cannot lose its prerequisite: %s", async text => {
  expect(extractSessionClues(text).constraints).toEqual([]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(0), { auth })).toMatchObject({ allowed: false, reason: "protected_evidence_incomplete" });
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(0), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test("only a qualifying continuation changes rule coverage", async () => {
  const { hasTrailingQualification } = await import("../src/snapshot-evidence.js");
  expect(hasTrailingQualification("\nunless QA approves.")).toBe(true);
  expect(hasTrailingQualification(".\r\n  except on staging.")).toBe(true);
  expect(hasTrailingQualification("\n\n- 除非获得批准。")).toBe(true);
  expect(hasTrailingQualification("\nContinue testing")).toBe(false);
  expect(hasTrailingQualification("\n~~~\nunless QA approves.\n~~~")).toBe(false);
});

test("an unrelated follow-up does not duplicate unconditional history", async () => {
  const rule = "Never edit config.ts";
  const prompt = rule + "\nContinue testing";
  fs.writeFileSync(file, turn("Translate the documentation.\n" + rule));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff() });
  expect(result.decoratedPrompt).toBe(result.record.provenanceBanner + "\n\n" + prompt);
});

test.each(["如果审核通过，运行测试；然后必须部署。", "If QA approves, run tests; then you must deploy.",
  "When QA signs off, run tests; check logs; you must publish.", "- 如果审核通过，运行测试；然后必须部署。"])
("inline conditional semicolons cannot detach instructions: %s", async text => {
  expect(extractSessionClues(text).constraints).toEqual([]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(0), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["Do not\nmodify a.ts", "Never\ndelete config.ts", "Don't\npush changes", "Must not\nedit config.ts",
  "请勿\n提交变更。", "勿\n删除文件", "不要\n运行测试", "禁止\n部署到生产环境", "请别\n提交", "生产区别动", "这个别改"])
("complete prohibition survives handoff: %s", async text => {
  expect(extractSessionClues(text).constraints).toEqual([text]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
    decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + text,
  }));
});

test.each(["Do not", "Never", "Don't", "Must not", "请勿", "请别", "勿", "Do not\n\nRun tests", "请勿\n谢谢。"])
("incomplete negative stem cannot be delivered: %s", async text => {
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["请分别删除 a.ts 和 b.ts", "识别文件格式", "特别检查日志", "告别旧版本", "按类别排序",
  "调整日志级别", "列出派别", "比较两者区别", "检查个别文件"])
("ordinary Chinese compounds are not prohibitions: %s", async text => {
  expect(extractSessionClues(text).constraints).toEqual([]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const result = dispatcher(() => auth).decide({ ...request, prompt: "检查状态", handoffEvidence: handoff(0) });
  expect(result.decoratedPrompt).toBe(result.record.provenanceBanner + "\n\n检查状态");
});

test("catalog clock advances without rewriting the checkpoint and rejects stale metadata after restart", async () => {
  fs.writeFileSync(file, turn("initial"));
  const scan = (at: number, archived = true) => store.ingest(ref, { recordPath: file, catalogMetaAt: at,
    live: live(), workspaceDir: "/work", title: "same", archived });
  const initial = await scan(now);
  if (initial?.readStatus !== "fresh") throw Error("expected a fresh snapshot");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TRIGGER reject_checkpoint_write BEFORE INSERT ON snapshots_v2
      BEGIN SELECT RAISE(ABORT, 'unexpected checkpoint replacement'); END;
      CREATE TRIGGER reject_checkpoint_update BEFORE UPDATE OF state ON snapshots_v2
      BEGIN SELECT RAISE(ABORT, 'unexpected checkpoint update'); END`);
    now += 70000;
    expect(await scan(now)).toMatchObject({ readStatus: "fresh", provenance: initial.provenance });
    expect(await scan(now + 100)).toMatchObject({ provenance: initial.provenance });
    store.close();
    store = open();
    expect(await scan(now + 50, false)).toMatchObject({ lifecycle: "archived", provenance: initial.provenance });
    db.exec("DROP TRIGGER reject_checkpoint_write; DROP TRIGGER reject_checkpoint_update");
  } finally {
    db.close();
  }
  expect(await scan(now + 101, false)).toMatchObject({ lifecycle: "idle_open",
    provenance: { snapshotVersion: initial.provenance.snapshotVersion + 1 } });
});

test.each(["**如果测试通过：**", "# 如果测试通过：", "## **If QA approves:**", "__When QA approves:__",
  "*If tests pass:*", "_If tests pass:_", "**If tests pass**:"])
("Markdown conditional header remains attached: %s", async heading => {
  const text = heading + "\n- 必须上线。";
  const rule = heading + "\n- 必须上线";
  expect(extractSessionClues(text).constraints).toEqual([rule]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver });
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
    decoratedPrompt: result.record.provenanceBanner + "\n\ncontinue\n\n" + rule,
  }));
});

test.each(["**如果：**", "# If QA:", "## __If:__"])("ambiguous Markdown condition fails closed: %s", async heading => {
  fs.writeFileSync(file, turn(heading + "\n- 必须上线。"));
  await ingest();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff() }).reason).toBe("protected_evidence_incomplete");
});

test.each(["支付相关的部分别动，其他的可以改。", "其他部分别碰。", "这个成分别改。", "评分别删。"])
("Chinese subject ending in 分 keeps its prohibition: %s", async text => {
  const rule = text.slice(0, -1);
  expect(extractSessionClues(text).constraints).toEqual([rule]);
  fs.writeFileSync(file, turn(text));
  await ingest();
  expect(evaluateHandoffSourceEvidence(handoff(), { auth })).toEqual({ allowed: true, protectedConstraints: [rule] });
});

test.each(["Implement token refresh.", "Add password confirmation.", "实现密码重置功能。", "支持令牌刷新。", "Improve token renewal handling."])
("technical task is preserved during credential filtering: %s", async prompt => {
  fs.writeFileSync(file, turn("Never delete a.ts"));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, prompt, handoffEvidence: handoff(), deliver });
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
    decoratedPrompt: result.record.provenanceBanner + "\n\n" + prompt + "\n\nNever delete a.ts",
  }));
});

test.each(["**如果测试通过：", "## __If QA approves:"])("unclosed Markdown prerequisite fails closed: %s", async heading => {
  fs.writeFileSync(file, turn(heading + "\n- 必须上线。"));
  await ingest();
  const deliver = vi.fn();
  expect(dispatcher(() => auth).decide({ ...request, handoffEvidence: handoff(), deliver }))
    .toMatchObject({ reason: "protected_evidence_incomplete", decoratedPrompt: "" });
  expect(deliver).not.toHaveBeenCalled();
});

test.each(["password=confirmation", "token: refresh", "password 'confirmation'", "token refreshPrivate123",
  "Bearer refreshPrivate123", "密码：demoPrivate123"])("credential evidence still masks %s", async literal => {
  fs.writeFileSync(file, turn("Never delete a.ts"));
  await ingest();
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const result = dispatcher(() => auth).decide({ ...request, prompt: "Inspect " + literal, handoffEvidence: handoff(), deliver });
  expect(result.status).toBe("dispatched");
  expect(result.decoratedPrompt).toContain("[redacted]");
  expect(JSON.stringify(deliver.mock.calls) + fs.readFileSync(path.join(dir, "queue.log"), "utf8"))
    .not.toMatch(/confirmation|refresh|demoPrivate123/);
});
