export type CCSubagentStatus =
  | "running"
  | "completed"
  | "failed"
  | "killed"
  | "cancelled";

export type CCSubagentFailureCode =
  | "agent_failed"
  | "agent_killed"
  | "agent_cancelled"
  | "subagent_identity_conflict"
  | "subagent_clone_ambiguous"
  | "workspace_removed"
  | "detail_unavailable";

export type CCSubagentNextAction =
  | "open_detail"
  | "retry"
  | "wait_for_mac"
  | "return_to_parent"
  | "reopen_workspace";

export type CCSubagentProjection = {
  toolUseId: string;
  agentId?: string;
  agentType?: string;
  status: CCSubagentStatus;
  showsSpinner: boolean;
  failureCode?: CCSubagentFailureCode;
  failureSummary?: string;
  nextAction?: CCSubagentNextAction;
};

export type CCSubagentFailureMetadata = {
  failureCode: CCSubagentFailureCode;
  nextAction: CCSubagentNextAction;
};

export type CCSubagentProtectedFailure = {
  failureSummary: string;
};

export type CCSubagentFailureEvidence = {
  metadata: CCSubagentFailureMetadata;
  protected: CCSubagentProtectedFailure;
};

export const CC_SUBAGENT_CLOUD_METADATA_FIELDS = [
  "failureCode",
  "nextAction",
] as const;

export const CC_SUBAGENT_PROTECTED_FIELDS = ["failureSummary"] as const;
