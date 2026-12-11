export type RefCommand = {
  kind: "read" | "observe" | "execute";
  target: Record<string, unknown>;
};

export type ObservationRelease = {
  observationKey: string;
  remaining: number;
};

export class CodexObservationRefs {
  private readonly consumers = new Map<string, Set<string>>();
  private readonly releases = new Map<string, ObservationRelease>();
  readonly commandLog: RefCommand[] = [];

  retain(observationKey: string, consumerId: string): void {
    let set = this.consumers.get(observationKey);
    if (!set) {
      set = new Set();
      this.consumers.set(observationKey, set);
    }
    set.add(consumerId);
    this.commandLog.push({
      kind: "observe",
      target: { observationKey, consumerId, count: set.size },
    });
  }

  release(observationKey: string, consumerId: string): void {
    const set = this.consumers.get(observationKey);
    if (!set) return;
    set.delete(consumerId);
    const remaining = set.size;
    if (remaining === 0) this.consumers.delete(observationKey);
    const release = { observationKey, remaining };
    this.releases.set(observationKey, release);
    this.commandLog.push({
      kind: "observe",
      target: { observationKey, consumerId, remaining },
    });
  }

  count(observationKey: string): number {
    return this.consumers.get(observationKey)?.size ?? 0;
  }

  isObserved(observationKey: string): boolean {
    return this.count(observationKey) > 0;
  }

  lastRelease(observationKey: string): ObservationRelease | null {
    if (this.isObserved(observationKey)) return null;
    return this.releases.get(observationKey) ?? null;
  }
}

export type ParentChildEdge = {
  parentThreadId: string;
  childThreadId: string;
  parentTurnId?: string;
  evidence: "official-item" | "verified-history";
  liveOwner?: boolean;
};

export class CodexParentChildIndex {
  private readonly edges = new Map<string, ParentChildEdge>();

  rememberEdge(edge: ParentChildEdge): void {
    this.edges.set(this.key(edge.parentThreadId, edge.childThreadId), { ...edge });
  }

  authorize(
    parentThreadId: string,
    childThreadId: string,
  ): { allowed: boolean; liveOwner: boolean } {
    const edge = this.edges.get(this.key(parentThreadId, childThreadId));
    if (!edge) return { allowed: false, liveOwner: false };
    return { allowed: true, liveOwner: edge.liveOwner === true };
  }

  canExecute(parentThreadId: string, childThreadId: string): boolean {
    return this.authorize(parentThreadId, childThreadId).liveOwner;
  }

  private key(parentThreadId: string, childThreadId: string): string {
    return `${parentThreadId}\0${childThreadId}`;
  }
}
