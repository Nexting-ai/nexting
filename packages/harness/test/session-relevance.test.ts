import { describe, expect, test } from "vitest";
import { DispatchDecisionEngine, SessionSnapshotStore, analyzePromptRelevance, extractMentionedFiles } from "../src/index.js";

const T0 = 1_800_000_000_000;

function makeStore() {
  return new SessionSnapshotStore({ now: () => T0 });
}

function seedSession(
  store: SessionSnapshotStore,
  opts: {
    id: string;
    msg: string;
    files?: string[];
    dir?: string;
    computerId?: string;
    engine?: "cc" | "codex";
    hot?: boolean;
    at?: number;
    lifecycle?: "idle_open" | "closed_recoverable" | "working" | "waiting_user";
  },
) {
  const startAt = opts.at ?? T0 - (opts.hot ? 5_000 : 7_200_000);
  store.apply({
    type: "turn_started",
    sessionId: opts.id,
    engine: opts.engine ?? "codex",
    computerId: opts.computerId ?? "local",
    workspaceDir: opts.dir ?? "/workspace/app",
    humanMessage: opts.msg,
    at: startAt,
  });
  if (opts.lifecycle === "working") return;
  if (opts.lifecycle === "waiting_user") {
    store.apply({ type: "waiting_user", sessionId: opts.id, at: startAt + 50 });
    return;
  }
  store.apply({
    type: "turn_completed",
    sessionId: opts.id,
    toolEditedFiles: opts.files ?? [],
    contextTokens: 7_000,
    at: startAt + 100,
  });
  if (opts.lifecycle === "closed_recoverable") {
    store.apply({ type: "window_closed", sessionId: opts.id, at: startAt + 150 });
  }
}

describe("session relevance selection & safety guards", () => {
  test("paraphrase without shared surface tokens beats hot unrelated session (R29 generalization)", () => {
    const store = makeStore();
    seedSession(store, { id: "A", msg: "跟踪包裹配送时效", hot: true });
    seedSession(store, { id: "B", msg: "退款申请的处理状态", hot: false });

    const engine = new DispatchDecisionEngine({ snapshots: store, now: () => T0 });
    const d = engine.decide({
      taskId: "t_paraphrase",
      prompt: "之前那笔钱要原路退回，进展如何",
      workspaceDir: "/workspace/app",
      computerId: "local",
      engine: "codex",
    });

    expect(d.status).toBe("dispatched");
    expect(d.record.selectedSessionId).toBe("B");
    expect(d.candidates[0]?.session.sessionId).toBe("B");
  });

  test("cross-lingual query matches English or Chinese target session over hot distractor (R30 & reverse)", () => {
    const store1 = makeStore();
    seedSession(store1, { id: "A", msg: "invoice delivery", hot: true });
    seedSession(store1, { id: "B", msg: "password reset", hot: false });
    const eng1 = new DispatchDecisionEngine({ snapshots: store1, now: () => T0 });
    const d1 = eng1.decide({
      taskId: "t_xling_zh2en",
      prompt: "继续上次那个密码重置",
      workspaceDir: "/workspace/app",
      computerId: "local",
      engine: "codex",
    });
    expect(d1.status).toBe("dispatched");
    expect(d1.record.selectedSessionId).toBe("B");

    const store2 = makeStore();
    seedSession(store2, { id: "C", msg: "优化发票打印模板", hot: true });
    seedSession(store2, { id: "D", msg: "排查数据库慢查询缺少索引迁移", hot: false });
    const eng2 = new DispatchDecisionEngine({ snapshots: store2, now: () => T0 });
    const d2 = eng2.decide({
      taskId: "t_xling_en2zh",
      prompt: "resume the database slow query index migration",
      workspaceDir: "/workspace/app",
      computerId: "local",
      engine: "codex",
    });
    expect(d2.status).toBe("dispatched");
    expect(d2.record.selectedSessionId).toBe("D");
  });

  test("meta format-instruction clauses do not hijack domain selection", () => {
    const store = makeStore();
    seedSession(store, { id: "A_fmt", msg: "只输出 JSON 数组不要解释 · 库存预警", hot: true });
    seedSession(store, { id: "B_inv", msg: "核对企业发票抬头与税号规则", hot: false });

    const engine = new DispatchDecisionEngine({ snapshots: store, now: () => T0 });
    const d = engine.decide({
      taskId: "t_fmt",
      prompt: "继续查企业开票税号缺失，只输出 JSON 数组，不要解释",
      workspaceDir: "/workspace/app",
      computerId: "local",
      engine: "codex",
    });
    expect(d.status).toBe("dispatched");
    expect(d.record.selectedSessionId).toBe("B_inv");
  });

  test("same folder or extension false-friends open fresh instead of colliding", () => {
    const store = makeStore();
    seedSession(store, { id: "A", msg: "edit src/billing.ts", hot: true });
    seedSession(store, { id: "B", msg: "edit src/telemetry.ts", hot: false });
    const engine = new DispatchDecisionEngine({ snapshots: store, now: () => T0 });

    const d = engine.decide({
      taskId: "t_path",
      prompt: "edit src/timezone.ts",
      workspaceDir: "/workspace/app",
      computerId: "local",
      engine: "codex",
    });
    expect(d.status).toBe("dispatched");
    expect(d.action).toBe("open_new");
    expect(d.record.selectedSessionId).toBeNull();
  });

  test("equal-relevance ambiguity with distinct candidate descriptions triggers clarify without thermal guess", () => {
    const store = makeStore();
    seedSession(store, { id: "A", msg: "改表头排序", files: ["ui/table.ts"], hot: true });
    seedSession(store, { id: "B", msg: "改分页偏移", files: ["ui/table.ts"], hot: false });
    const engine = new DispatchDecisionEngine({ snapshots: store, now: () => T0 });

    const d = engine.decide({
      taskId: "t_clarify",
      prompt: "继续处理 ui/table.ts",
      workspaceDir: "/workspace/app",
      computerId: "local",
      engine: "codex",
      targetFiles: ["ui/table.ts"],
    });
    expect(d.status).toBe("clarify");
    expect(d.admission).toBe("none");
    expect(d.record.selectedSessionId).toBeNull();
    expect(d.candidates.map(c => c.session.sessionId)).toEqual(["A", "B"]);
  });

  test("cross-computer sessions are excluded from auto-selection", () => {
    const store = makeStore();
    seedSession(store, { id: "S_macA", msg: "refund webhook fix", computerId: "mac-a", hot: true });
    const engine = new DispatchDecisionEngine({ snapshots: store, now: () => T0 });

    const d = engine.decide({
      taskId: "t_comp",
      prompt: "continue refund webhook fix",
      workspaceDir: "/workspace/app",
      computerId: "mac-b",
      engine: "codex",
    });
    expect(d.candidates).toEqual([]);
    expect(d.action).toBe("open_new");
  });

  test("structured delivery receipts lacking or mismatching target sessionId settle as delivery_uncertain", () => {
    const store = makeStore();
    seedSession(store, { id: "A", msg: "refund webhook fix", files: ["src/refund.ts"], hot: true });
    const engine = new DispatchDecisionEngine({ snapshots: store, now: () => T0 });

    const missing = engine.decide({
      taskId: "t_missing",
      prompt: "fix src/refund.ts",
      workspaceDir: "/workspace/app",
      computerId: "local",
      targetFiles: ["src/refund.ts"],
      deliver: () => ({ status: "delivered", deliveryId: "ack_1", computerId: "local", sessionId: undefined }),
    });
    expect(missing.status).toBe("delivery_uncertain");

    const wrong = engine.decide({
      taskId: "t_wrong",
      prompt: "fix src/refund.ts",
      workspaceDir: "/workspace/app",
      computerId: "local",
      targetFiles: ["src/refund.ts"],
      deliver: () => ({ status: "delivered", deliveryId: "ack_2", computerId: "local", sessionId: "other_sess" }),
    });
    expect(wrong.status).toBe("delivery_uncertain");
  });

  test("file extractor preserves extensions inside dotted paths without breaking clause splitting", () => {
    const prompt = "update src/v2/tax-rate.ts and check config/default.json.";
    expect(extractMentionedFiles(prompt)).toEqual(["src/v2/tax-rate.ts", "config/default.json"]);
    const analysis = analyzePromptRelevance({ prompt });
    expect(analysis.targetFiles).toEqual(["src/v2/tax-rate.ts", "config/default.json"]);
  });

  test("regression guards: workItem priority, fresh intent with workItem, worktree isolation, index.ts resolution, slash prose, business numbers, and explicit cross-host refusal", () => {
    // 1) Long domain text cannot override explicit workItemId match
    const sWork = makeStore();
    sWork.apply({ type: "turn_started", sessionId: "W_match", engine: "codex", computerId: "local", workspaceDir: "/workspace/app", workItemId: "WI-42", humanMessage: "处理工单", at: T0 - 7_200_000 });
    sWork.apply({ type: "turn_completed", sessionId: "W_match", toolEditedFiles: [], contextTokens: 5_000, at: T0 - 7_199_000 });
    seedSession(sWork, { id: "W_text_heavy", msg: "排查企业微信支付退款流程和用户账单对账异常", hot: true });
    const eWork = new DispatchDecisionEngine({ snapshots: sWork, now: () => T0 });
    const dWork = eWork.decide({ taskId: "t_wi", prompt: "排查企业微信支付退款流程和用户账单对账异常", workspaceDir: "/workspace/app", computerId: "local", workItemId: "WI-42" });
    expect(dWork.record.selectedSessionId).toBe("W_match");

    // 2) Fresh intent applies even when request carries a new unmatched workItemId
    const sFreshWi = makeStore();
    seedSession(sFreshWi, { id: "S_popup", msg: "修复登录弹窗", hot: true });
    const eFreshWi = new DispatchDecisionEngine({ snapshots: sFreshWi, now: () => T0 });
    const dFreshWi = eFreshWi.decide({ taskId: "t_fwi", prompt: "新开会话修复登录弹窗", workspaceDir: "/workspace/app", computerId: "local", workItemId: "WI-NEW" });
    expect(dFreshWi.action).toBe("open_new");

    // 3) Nested worktree paths (/repo vs /repo/.worktrees/other) do not cross-match relative files
    const sWt = makeStore();
    seedSession(sWt, { id: "S_wt", dir: "/repo/.worktrees/other", msg: "退款逻辑", files: ["src/pay.ts"], hot: true });
    const eWt = new DispatchDecisionEngine({ snapshots: sWt, now: () => T0 });
    const dWt = eWt.decide({ taskId: "t_wt", prompt: "更新 src/pay.ts 退款", workspaceDir: "/repo", computerId: "local", targetFiles: ["src/pay.ts"] });
    expect(dWt.action).toBe("open_new");

    // 4) Generic basename index.ts resolves via workspaceDir instead of colliding as unknown generic filename
    const sIdx = makeStore();
    seedSession(sIdx, { id: "S_idx", dir: "/workspace/app", msg: "入口调整", files: ["/workspace/app/index.ts"], hot: true });
    const eIdx = new DispatchDecisionEngine({ snapshots: sIdx, now: () => T0 });
    const dIdx = eIdx.decide({ taskId: "t_idx", prompt: "修改 index.ts", workspaceDir: "/workspace/app", computerId: "local", targetFiles: ["index.ts"] });
    expect(dIdx.record.selectedSessionId).toBe("S_idx");

    // 5) Real business numbers (1042 vs 2089) and identical non-synthetic twin topics both clarify
    const sNum = makeStore();
    seedSession(sNum, { id: "S_1042", msg: "fix invoice 1042", at: T0 - 5_000, hot: true });
    seedSession(sNum, { id: "S_2089", msg: "fix invoice 2089", at: T0 - 5_000, hot: true });
    const eNum = new DispatchDecisionEngine({ snapshots: sNum, now: () => T0 });
    const dNum = eNum.decide({ taskId: "t_num", prompt: "fix invoice", workspaceDir: "/workspace/app", computerId: "local" });
    expect(dNum.status).toBe("clarify");

    const sSame = makeStore();
    seedSession(sSame, { id: "S_dup_1", msg: "fix refund webhook", at: T0 - 5_000, hot: true });
    seedSession(sSame, { id: "S_dup_2", msg: "fix refund webhook", at: T0 - 5_000, hot: true });
    expect(new DispatchDecisionEngine({ snapshots: sSame, now: () => T0 }).decide({
      taskId: "t_dup", prompt: "fix refund webhook", workspaceDir: "/workspace/app", computerId: "local",
    }).status).toBe("clarify");

    // 6) Negative phrasing ("不要接入接口", "do not start a new session") and slash terms (iOS/Android) do not misroute
    expect(extractMentionedFiles("Fix invoice validation for iOS/Android and CI/CD")).toEqual([]);
    const negAnalysis = analyzePromptRelevance({ prompt: "继续修改表格分页，不要接入接口" });
    expect(negAnalysis.hasFreshIntent).toBe(false);
    expect(analyzePromptRelevance({ prompt: "do not start a new session, keep going" }).hasFreshIntent).toBe(false);

    // 7) Explicit targetSessionId on a different computer is refused with computer cause
    const sPin = makeStore();
    seedSession(sPin, { id: "S_remote", computerId: "mac-remote", msg: "remote work", hot: true });
    const ePin = new DispatchDecisionEngine({ snapshots: sPin, now: () => T0 });
    const dPin = ePin.decide({ taskId: "t_pin", prompt: "continue", workspaceDir: "/workspace/app", computerId: "mac-local", targetSessionId: "S_remote" });
    expect(dPin.status).toBe("target_unavailable");
  });
});
