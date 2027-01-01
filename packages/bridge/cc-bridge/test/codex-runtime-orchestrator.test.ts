import { describe, expect, it } from "vitest";
import {
  CodexRuntimeOrchestrator,
  type RuntimeKind,
} from "../src/engine/codex-runtime-orchestrator.js";

const THREAD = "11111111-2222-3333-4444-555555555555";

function orchestrator() {
  let id = 0;
  return new CodexRuntimeOrchestrator({
    newId: () => `lease-${++id}`,
  });
}

describe("CodexRuntimeOrchestrator", () => {
  it("returns stable route reasons for new, Desktop, and managed sessions", () => {
    const o = orchestrator();
    expect(o.decide(undefined)).toMatchObject({
      route: "managed",
      reasonCode: "new_thread_managed",
      safeToRetry: true,
    });

    o.updateDesktop({
      available: false,
      runtimeId: "desktop-a",
      connectionEpoch: 1,
    });
    expect(o.decide(THREAD)).toMatchObject({
      route: "managed",
      reasonCode: "desktop_unavailable",
      safeToRetry: true,
    });

    o.updateDesktop({
      available: true,
      runtimeId: "desktop-a",
      connectionEpoch: 2,
    });
    expect(o.decide(THREAD)).toMatchObject({
      route: "desktop",
      reasonCode: "desktop_available",
      runtimeId: "desktop-a",
      connectionEpoch: 2,
      safeToRetry: true,
    });
  });

  it("keeps one active execution lease per thread", () => {
    const o = orchestrator();
    o.updateDesktop({
      available: true,
      runtimeId: "desktop-a",
      connectionEpoch: 1,
    });
    const first = o.acquire(THREAD, "desktop");
    const again = o.acquire(THREAD, "desktop");

    expect(first.route).toBe("desktop");
    expect(first.executionLeaseId).toBe("lease-1");
    expect(again).toMatchObject({
      route: "desktop",
      reasonCode: "existing_lease",
      executionLeaseId: first.executionLeaseId,
    });
    expect(o.getLease(THREAD)?.state).toBe("active");
  });

  it("rejects a second runtime while another lease owns the thread", () => {
    const o = orchestrator();
    o.updateDesktop({
      available: true,
      runtimeId: "desktop-a",
      connectionEpoch: 1,
    });
    o.acquire(THREAD, "desktop");

    expect(o.acquire(THREAD, "managed")).toMatchObject({
      route: "reject",
      reasonCode: "runtime_ownership_conflict",
      safeToRetry: false,
    });
  });

  it("marks Desktop leases stale when the connection epoch changes", () => {
    const o = orchestrator();
    o.updateDesktop({
      available: true,
      runtimeId: "desktop-a",
      connectionEpoch: 1,
    });
    const lease = o.acquire(THREAD, "desktop");

    o.updateDesktop({
      available: true,
      runtimeId: "desktop-a",
      connectionEpoch: 2,
    });

    expect(o.getLease(THREAD)).toMatchObject({
      executionLeaseId: lease.executionLeaseId,
      state: "stale",
      staleReason: "connection_epoch_changed",
    });
    expect(o.decide(THREAD)).toMatchObject({
      route: "reject",
      reasonCode: "runtime_lease_stale",
      safeToRetry: false,
    });
  });

  it.each([
    [
      "active turn",
      (o: CodexRuntimeOrchestrator, id: string) => o.setActiveTurn(id, true),
    ],
    [
      "dispatching",
      (o: CodexRuntimeOrchestrator, id: string) =>
        o.setDispatchState(id, "dispatching"),
    ],
    [
      "unconfirmed dispatch",
      (o: CodexRuntimeOrchestrator, id: string) =>
        o.setDispatchState(id, "unconfirmed"),
    ],
    [
      "control request",
      (o: CodexRuntimeOrchestrator, id: string) =>
        o.setOpenControlRequests(id, 1),
    ],
  ])("blocks transfer while there is an %s", (_label, block) => {
    const o = orchestrator();
    const lease = o.acquire(THREAD, "managed");
    block(o, lease.executionLeaseId!);

    expect(
      o.transfer(THREAD, {
        runtimeKind: "desktop",
        runtimeId: "desktop-a",
        connectionEpoch: 7,
      }),
    ).toMatchObject({
      route: "reject",
      reasonCode: "handoff_blocked",
      safeToRetry: false,
    });
    expect(o.getLease(THREAD)?.runtimeKind).toBe("managed");
  });

  it("transfers an idle lease explicitly and issues a fresh token", () => {
    const o = orchestrator();
    const managed = o.acquire(THREAD, "managed");
    o.updateDesktop({
      available: true,
      runtimeId: "desktop-a",
      connectionEpoch: 4,
    });
    const desktop = o.transfer(THREAD, {
      runtimeKind: "desktop",
      runtimeId: "desktop-a",
      connectionEpoch: 4,
    });

    expect(desktop).toMatchObject({
      route: "desktop",
      reasonCode: "handoff_complete",
      executionLeaseId: "lease-2",
      runtimeId: "desktop-a",
      connectionEpoch: 4,
    });
    expect(desktop.executionLeaseId).not.toBe(managed.executionLeaseId);
  });

  it("only the current lease token can mutate or release ownership", () => {
    const o = orchestrator();
    const lease = o.acquire(THREAD, "managed");

    expect(o.setActiveTurn("wrong-token", true)).toBe(false);
    expect(o.release(THREAD, "wrong-token")).toBe(false);
    expect(o.getLease(THREAD)?.activeTurn).toBe(false);
    expect(o.release(THREAD, lease.executionLeaseId!)).toBe(true);
    expect(o.getLease(THREAD)).toBeUndefined();
  });

  it("rekeys a provisional new-thread lease to the canonical thread id", () => {
    const o = orchestrator();
    const lease = o.acquire("new", "managed");

    expect(o.rekeyLease("new", THREAD)).toBe(true);
    expect(o.getLease("new")).toBeUndefined();
    expect(o.getLease(THREAD)).toMatchObject({
      executionLeaseId: lease.executionLeaseId,
      threadId: THREAD,
    });
    expect(o.releaseByToken(lease.executionLeaseId!)).toBe(true);
    expect(o.getLease(THREAD)).toBeUndefined();
  });

  it("previews handoff blockers without mutating the lease", () => {
    const o = orchestrator();
    const lease = o.acquire(THREAD, "managed");
    o.setDispatchState(lease.executionLeaseId!, "unconfirmed");

    expect(o.canTransfer(THREAD)).toMatchObject({
      route: "reject",
      reasonCode: "handoff_blocked",
      blockers: ["dispatch_unresolved"],
    });
    expect(o.getLease(THREAD)?.runtimeKind).toBe("managed");
  });

  it("accepts an explicit runtime id for managed compatibility transports", () => {
    const o = orchestrator();
    const route = o.acquire(THREAD, "managed", {
      runtimeId: "managed-stdio-42",
    });
    expect(route).toMatchObject({
      route: "managed" satisfies RuntimeKind,
      runtimeId: "managed-stdio-42",
    });
  });
});
