import { expect, test, vi } from "vitest";
import intent from "./fixtures/planning-intent.json";
import { fixture, host, scenario } from "./verification-fixture.js";
import {
  convert04PlanFor08, evaluate08Acceptance, executeBridgeDispatchWithBudget, executeDispatchV2,
  InMemoryHandoffOperationStore, mapPlanTo08Input, planDeterministicExecutionV2, TaskBudgetController,
  verifiedHandoffAck, verifyStepAuthorization7Way, verifyStepAuthorizationGrant,
  type BridgeExecution, type HandoffDeliveryReceiptV2,
} from "../src/index.js";

function planning() {
  const engines = ["codex", "cc"] as const;
  const budget = new TaskBudgetController();
  budget.configureTask("task", 3000);
  return planDeterministicExecutionV2({ ...intent, explicitCollaboration: { requiresIndependentReview: true } },
    { taskId: "task", hostAuth: host, activePledges: [], reworkCount: 0, maxRedoLimit: 2, budget,
      availablePlannerEngines: engines.map(engine => ({ engine, healthy: true, authStatus: "ok" })),
      engineCapabilities: { schedulerEngines: engines, deliverableEngines: engines, snapshotEngines: engines,
        supportsTurnEndBrief: () => true } }, 20);
}

const handoff = { mode: "delta_only", evidence: { evidenceStatus: "not_applicable_open_new_no_prior_history" } } as const;
function bridge(f: ReturnType<typeof fixture>, transportDeliver: BridgeExecution["transportDeliver"]): BridgeExecution {
  return { decision: f.packet, operationStore: f.store, budget: f.budget, hostAuth: host, now: 25,
    intent: { allowQueueMatchedBusy: false }, handoff, transportDeliver };
}

test("04 → 05 → 06 rejects a write path on a read-only step, even without a grant", () => {
  for (const step of planning().steps) {
    expect(step.touchScope).toEqual([]);
    const forged = { ...step, touchScope: ["result.txt"] };
    expect(verifyStepAuthorizationGrant(forged, host, 25)).toMatchObject({ valid: false, cause: "unauthorized_scope" });
    expect(verifyStepAuthorization7Way(forged, host, true, 25).ok).toBe(false);
  }
});

test("04 → 08 rejects a substituted reviewer under the original frozen digest", () => {
  const plan = planning();
  const [owner, reviewer] = plan.steps;
  const { packet: { refusal: _refusal, ...packet } } = fixture();
  const route = { decision: { ...packet, operationId: owner.operationId, stepContract: owner },
    sourceEvidenceContract: packet.sourceEvidenceContract };
  expect(convert04PlanFor08(plan, host, [route], 400).plan.steps).toHaveLength(2);
  const steps = [owner, { ...reviewer, participantId: "impostor" }];
  expect(() => convert04PlanFor08({ ...plan, steps }, host, [route], 400)).toThrow("invalid_plan_digest");
  expect(() => convert04PlanFor08({ ...plan, steps: [owner] }, host, [route], 400)).toThrow("invalid_plan_digest");
});

test("04 → bridge refuses missing or stripped step constraints before transport", async () => {
  for (const change of [null, { hardConstraints: [] }, { forbiddenActions: [] },
    { hardConstraints: ["联网"], forbiddenActions: ["禁止联网"] }]) {
    const f = fixture("task", undefined, false, { constrained: true });
    const step = { ...f.packet.stepContract };
    if (!change) {
      Reflect.deleteProperty(step, "hardConstraints");
      Reflect.deleteProperty(step, "forbiddenActions");
    } else Object.assign(step, change);
    const send = vi.fn();
    const delivery = await executeBridgeDispatchWithBudget({ ...bridge(f, send), decision: { ...f.packet, stepContract: step } });
    expect(delivery.status).toBe("cancelled");
    expect(send).not.toHaveBeenCalled();
    expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  }
});

test("06 → 08 rejects the same operation and native turn sent without 禁止联网", async () => {
  const f = fixture("task", undefined, false, { constrained: true });
  const budget = new TaskBudgetController();
  budget.configureTask("task", 3000);
  const { refusal: _refusal, ...decision } = f.packet;
  let sent = "", outer = "", ackStatus: string | undefined, receipt: HandoffDeliveryReceiptV2 | undefined;
  const delivery = await executeBridgeDispatchWithBudget(bridge(f, async payload => {
    outer = payload.decoratedPrompt;
    receipt = await executeDispatchV2({ budget, hostAuth: host, handoff, operationStore: new InMemoryHandoffOperationStore(() => host),
      decision: { ...decision, stepContract: { ...decision.stepContract, hardConstraints: [] } },
      transportDeliver: async (message, gate) => {
        let commit: (() => boolean) | undefined;
        if (!gate(() => true, undefined, fn => { commit = fn; }) || !commit?.()) throw Error("not sent");
        sent = message.decoratedPrompt;
        return { operationId: message.operationId, dispatchId: message.dispatchId, transportStatus: "acked",
          nativeAccountScopePresent: true, nativeAccountScope: null, nativeComputerId: "desk", nativeEngine: "codex",
          nativeSessionId: "native", nativeTurnId: "turn", deliveryId: "delivery" };
      } });
    const ack = verifiedHandoffAck(payload, receipt);
    if (ack.outcomeKind === "transport_ack") ackStatus = ack.transportStatus;
    return ack;
  }));
  expect(outer).toContain("禁止联网");
  expect(sent).toContain("联网");
  expect(sent).not.toContain("禁止联网");
  expect(receipt).toMatchObject({ status: "confirmed", sentContentDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(ackStatus).toBe("uncertain");
  expect(delivery.status).toBe("delivery_uncertain");
  const control = await scenario("task", undefined, { constrained: true });
  const input = mapPlanTo08Input(control.plan, control.runtime);
  const report = await evaluate08Acceptance({ ...input, deliveries: [delivery] });
  expect(report.verdict).toBe("rejected");
  expect(report.redLines.flatMap(line => line.violations.map(v => v.message))).toContain("duplicate_or_unconfirmed_delivery");
});

test("atomic send admission counts 100 spent plus 1000 reserved against the frozen 1050 ceiling", async () => {
  const f = fixture("task", undefined, false, { ceiling: 1050 });
  expect(f.budget.readonlyView("task")).toMatchObject({ maxTokens: 3000, usedTokens: 100 });
  const send = vi.fn();
  const delivery = await executeBridgeDispatchWithBudget(bridge(f, send));
  expect(delivery.status).toBe("budget_exceeded");
  expect(send).not.toHaveBeenCalled();
  const events = f.budget.listEvents("task");
  expect(events).toContainEqual(expect.objectContaining({ type: "budget.reserved", reservedTokens: 1000 }));
  expect(events.some(e => e.type === "budget.send_admitted" && e.callKind === "bridge_dispatch")).toBe(false);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);

  const concurrent = fixture("task", undefined, false, { ceiling: 1100 });
  expect(concurrent.budget.reserveBudget("task", "peer", "independent_review", "peer-call", 1, 1).allowed).toBe(true);
  expect((await executeBridgeDispatchWithBudget(bridge(concurrent, send))).status).toBe("budget_exceeded");
  expect(send).not.toHaveBeenCalled();
  expect(concurrent.budget.readonlyView("task").reservedTokens).toBe(1);
  const exact = await scenario("task", undefined, { ceiling: 1100 });
  expect((await evaluate08Acceptance(mapPlanTo08Input(exact.plan, exact.runtime))).verdict).toBe("accepted");
});

test("08 requires a different native session even when the reviewer may use the same engine", async () => {
  for (const session of ["separate", "native"]) {
    const f = await scenario("task", undefined, { sameEngineReviewSession: session });
    const result = await evaluate08Acceptance(mapPlanTo08Input(f.plan, f.runtime));
    expect(result.verdict, JSON.stringify(result.redLines)).toBe(session === "native" ? "rejected" : "accepted");
    if (session === "native") expect(result.redLines[1].violations[0].message).toBe("invalid_independent_review");
  }
});
