// Codex-only runtime ownership model. Desktop IPC and managed app-server are
// two transports for one logical thread, but only one may execute at a time.
// This module is deliberately pure/in-memory: durable intent ownership lives in
// the cloud ledger, while these leases prevent one bridge process from pairing
// or handing off runtimes unsafely.

import { randomUUID } from "node:crypto";

export type RuntimeKind = "desktop" | "managed";
export type Route = RuntimeKind | "cloudQueue" | "reject" | "unconfirmed";

export type RouteReasonCode =
  | "new_thread_managed"
  | "desktop_available"
  | "desktop_unavailable"
  | "existing_lease"
  | "runtime_ownership_conflict"
  | "runtime_lease_stale"
  | "handoff_blocked"
  | "handoff_complete";

export type DispatchState = "idle" | "dispatching" | "unconfirmed";
export type LeaseState = "active" | "stale";

export type CodexExecutionLease = {
  executionLeaseId: string;
  threadId: string;
  runtimeKind: RuntimeKind;
  runtimeId: string;
  connectionEpoch?: number;
  state: LeaseState;
  staleReason?: "connection_epoch_changed" | "runtime_unavailable";
  activeTurn: boolean;
  dispatchState: DispatchState;
  openControlRequests: number;
  createdAt: number;
  updatedAt: number;
};

export type RouteDecision = {
  route: Route;
  reasonCode: RouteReasonCode;
  safeToRetry: boolean;
  executionLeaseId?: string;
  runtimeId?: string;
  connectionEpoch?: number;
  blockers?: Array<
    "active_turn" | "dispatch_unresolved" | "control_request" | "stale_lease"
  >;
};

type DesktopRuntime = {
  available: boolean;
  runtimeId: string;
  connectionEpoch: number;
};

type RuntimeTarget = {
  runtimeKind: RuntimeKind;
  runtimeId?: string;
  connectionEpoch?: number;
};

type OrchestratorOptions = {
  newId?: () => string;
  now?: () => number;
  managedRuntimeId?: string;
};

function decisionFromLease(
  lease: CodexExecutionLease,
  reasonCode: RouteReasonCode,
): RouteDecision {
  return {
    route: lease.runtimeKind,
    reasonCode,
    safeToRetry: true,
    executionLeaseId: lease.executionLeaseId,
    runtimeId: lease.runtimeId,
    ...(lease.connectionEpoch !== undefined
      ? { connectionEpoch: lease.connectionEpoch }
      : {}),
  };
}

export class CodexRuntimeOrchestrator {
  private readonly leases = new Map<string, CodexExecutionLease>();
  private readonly newId: () => string;
  private readonly now: () => number;
  private readonly managedRuntimeId: string;
  private desktop: DesktopRuntime | null = null;

  constructor(options: OrchestratorOptions = {}) {
    this.newId = options.newId ?? randomUUID;
    this.now = options.now ?? Date.now;
    this.managedRuntimeId = options.managedRuntimeId ?? "managed-app-server";
  }

  updateDesktop(runtime: DesktopRuntime): void {
    const previous = this.desktop;
    this.desktop = { ...runtime };
    for (const lease of this.leases.values()) {
      if (lease.runtimeKind !== "desktop" || lease.state !== "active") continue;
      const epochChanged =
        previous != null &&
        (lease.runtimeId !== runtime.runtimeId ||
          lease.connectionEpoch !== runtime.connectionEpoch);
      if (epochChanged || !runtime.available) {
        lease.state = "stale";
        lease.staleReason = epochChanged
          ? "connection_epoch_changed"
          : "runtime_unavailable";
        lease.updatedAt = this.now();
      }
    }
  }

  /** Reconfirm the current Desktop lease after observing its thread on the
   * new IPC connection. Keep outstanding execution state and the same token. */
  confirmDesktopLease(threadId: string, executionLeaseId: string): boolean {
    const lease = this.leases.get(threadId);
    const desktop = this.desktop;
    if (lease?.runtimeKind !== "desktop" || lease.executionLeaseId !== executionLeaseId ||
        !desktop?.available || lease.runtimeId !== desktop.runtimeId) return false;
    lease.connectionEpoch = desktop.connectionEpoch;
    lease.state = "active";
    delete lease.staleReason;
    lease.updatedAt = this.now();
    return true;
  }

  decide(threadId?: string): RouteDecision {
    if (!threadId || threadId === "new") {
      return {
        route: "managed",
        reasonCode: "new_thread_managed",
        runtimeId: this.managedRuntimeId,
        safeToRetry: true,
      };
    }

    const existing = this.leases.get(threadId);
    if (existing) {
      if (existing.state === "stale") {
        return {
          route: "reject",
          reasonCode: "runtime_lease_stale",
          executionLeaseId: existing.executionLeaseId,
          runtimeId: existing.runtimeId,
          ...(existing.connectionEpoch !== undefined
            ? { connectionEpoch: existing.connectionEpoch }
            : {}),
          blockers: ["stale_lease"],
          safeToRetry: false,
        };
      }
      return decisionFromLease(existing, "existing_lease");
    }

    if (this.desktop?.available) {
      return {
        route: "desktop",
        reasonCode: "desktop_available",
        runtimeId: this.desktop.runtimeId,
        connectionEpoch: this.desktop.connectionEpoch,
        safeToRetry: true,
      };
    }
    return {
      route: "managed",
      reasonCode: "desktop_unavailable",
      runtimeId: this.managedRuntimeId,
      safeToRetry: true,
    };
  }

  acquire(
    threadId: string,
    runtimeKind?: RuntimeKind,
    target: Omit<RuntimeTarget, "runtimeKind"> = {},
  ): RouteDecision {
    const existing = this.leases.get(threadId);
    if (existing) {
      if (existing.state === "stale") return this.decide(threadId);
      if (runtimeKind && existing.runtimeKind !== runtimeKind) {
        return {
          route: "reject",
          reasonCode: "runtime_ownership_conflict",
          executionLeaseId: existing.executionLeaseId,
          runtimeId: existing.runtimeId,
          ...(existing.connectionEpoch !== undefined
            ? { connectionEpoch: existing.connectionEpoch }
            : {}),
          safeToRetry: false,
        };
      }
      return decisionFromLease(existing, "existing_lease");
    }

    const chosen = runtimeKind ?? this.decide(threadId).route;
    if (chosen !== "desktop" && chosen !== "managed") {
      return this.decide(threadId);
    }
    if (chosen === "desktop" && !this.desktop?.available) {
      return {
        route: "reject",
        reasonCode: "desktop_unavailable",
        safeToRetry: true,
      };
    }

    const now = this.now();
    const lease: CodexExecutionLease = {
      executionLeaseId: this.newId(),
      threadId,
      runtimeKind: chosen,
      runtimeId:
        target.runtimeId ??
        (chosen === "desktop"
          ? this.desktop!.runtimeId
          : this.managedRuntimeId),
      ...(chosen === "desktop"
        ? {
            connectionEpoch:
              target.connectionEpoch ?? this.desktop!.connectionEpoch,
          }
        : {}),
      state: "active",
      activeTurn: false,
      dispatchState: "idle",
      openControlRequests: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.leases.set(threadId, lease);
    return decisionFromLease(
      lease,
      threadId === "new"
        ? "new_thread_managed"
        : chosen === "desktop"
          ? "desktop_available"
          : "desktop_unavailable",
    );
  }

  transfer(threadId: string, target: RuntimeTarget): RouteDecision {
    const current = this.leases.get(threadId);
    if (!current) {
      return this.acquire(threadId, target.runtimeKind, target);
    }
    if (
      current.state === "active" &&
      current.runtimeKind === target.runtimeKind &&
      current.runtimeId ===
        (target.runtimeId ??
          (target.runtimeKind === "desktop"
            ? this.desktop?.runtimeId
            : this.managedRuntimeId))
    ) {
      return decisionFromLease(current, "existing_lease");
    }

    const preview = this.canTransfer(threadId);
    if (preview.route === "reject") return preview;

    this.leases.delete(threadId);
    const route = this.acquire(threadId, target.runtimeKind, target);
    return route.route === target.runtimeKind
      ? { ...route, reasonCode: "handoff_complete" }
      : route;
  }

  getLease(threadId: string): CodexExecutionLease | undefined {
    const lease = this.leases.get(threadId);
    return lease ? { ...lease } : undefined;
  }

  release(threadId: string, executionLeaseId: string): boolean {
    const lease = this.leases.get(threadId);
    if (!lease || lease.executionLeaseId !== executionLeaseId) return false;
    this.leases.delete(threadId);
    return true;
  }

  releaseByToken(executionLeaseId: string): boolean {
    for (const [threadId, lease] of this.leases) {
      if (lease.executionLeaseId !== executionLeaseId) continue;
      this.leases.delete(threadId);
      return true;
    }
    return false;
  }

  rekeyLease(fromThreadId: string, toThreadId: string): boolean {
    if (fromThreadId === toThreadId) return this.leases.has(fromThreadId);
    const lease = this.leases.get(fromThreadId);
    if (!lease || this.leases.has(toThreadId)) return false;
    this.leases.delete(fromThreadId);
    lease.threadId = toThreadId;
    lease.updatedAt = this.now();
    this.leases.set(toThreadId, lease);
    return true;
  }

  canTransfer(threadId: string): RouteDecision {
    const lease = this.leases.get(threadId);
    if (!lease) {
      return {
        route: "reject",
        reasonCode: "runtime_ownership_conflict",
        safeToRetry: false,
      };
    }
    const blockers = this.transferBlockers(lease);
    if (blockers.length > 0) {
      return {
        route: "reject",
        reasonCode: "handoff_blocked",
        executionLeaseId: lease.executionLeaseId,
        runtimeId: lease.runtimeId,
        ...(lease.connectionEpoch !== undefined
          ? { connectionEpoch: lease.connectionEpoch }
          : {}),
        blockers,
        safeToRetry: false,
      };
    }
    return decisionFromLease(lease, "existing_lease");
  }

  setActiveTurn(executionLeaseId: string, active: boolean): boolean {
    return this.updateByToken(executionLeaseId, (lease) => {
      lease.activeTurn = active;
    });
  }

  setDispatchState(executionLeaseId: string, state: DispatchState): boolean {
    return this.updateByToken(executionLeaseId, (lease) => {
      lease.dispatchState = state;
    });
  }

  setOpenControlRequests(executionLeaseId: string, count: number): boolean {
    return this.updateByToken(executionLeaseId, (lease) => {
      lease.openControlRequests = Math.max(0, Math.floor(count));
    });
  }

  private updateByToken(
    executionLeaseId: string,
    update: (lease: CodexExecutionLease) => void,
  ): boolean {
    for (const lease of this.leases.values()) {
      if (lease.executionLeaseId !== executionLeaseId) continue;
      update(lease);
      lease.updatedAt = this.now();
      return true;
    }
    return false;
  }

  private transferBlockers(
    lease: CodexExecutionLease,
  ): NonNullable<RouteDecision["blockers"]> {
    const blockers: NonNullable<RouteDecision["blockers"]> = [];
    if (lease.state === "stale") blockers.push("stale_lease");
    if (lease.activeTurn) blockers.push("active_turn");
    if (lease.dispatchState !== "idle") blockers.push("dispatch_unresolved");
    if (lease.openControlRequests > 0) blockers.push("control_request");
    return blockers;
  }
}
