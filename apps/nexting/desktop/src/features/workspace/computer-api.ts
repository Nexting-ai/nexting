import type { PaperEvent } from "./workspace-model";

export type ComputerIdentity = { accountId: string; sourceDeviceId: string };
export type Interaction = {
  id: string;
  kind: "approval" | "question";
  kernelEpoch: string;
  status?: string;
  toolName?: string;
  reason?: string;
  questions?: Array<{
    id: string;
    question?: string;
    title?: string;
    header?: string;
    detail?: string;
    intent?: { kind: "plan-review"; approve: string };
    multiSelect?: boolean;
    options?: Array<
      string | { label: string; value?: string; description?: string }
    >;
  }>;
};

/** Optional history adapter used by the shared transcript view. */
export interface ComputerClient {
  readonly identity: ComputerIdentity;
  history(id: string, before?: string): Promise<{
    events: PaperEvent[]; sessionId?: string; hasMore?: boolean; cursor?: string;
  }>;
}
