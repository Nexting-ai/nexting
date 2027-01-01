import { type ConsoleRequestAction, type ConsoleWork, type DispatchEngine, type WorkObservation } from "../dispatch-bar/dispatch-policy";

export type HubActivityGroup = "pending" | "running" | "scheduled" | "recent";

export type HubActivityItem = {
  localOnly?: boolean;
  id: string;
  workId: string;
  observation?: WorkObservation;
  entryId?: string;
  group: HubActivityGroup;
  kind: "approval" | "question" | "work" | "schedule" | "result" | "failure";
  execution?: ConsoleWork["execution"];
  engine: DispatchEngine | null;
  engineLabel: string;
  sessionId: string;
  title: string;
  subtitle: string;
  commandText?: string;
  occurredAt: number;
  encrypted: boolean;
  /** No shareable text was returned. This is independent of transport protection. */
  statusOnly?: boolean;
  failureCode?: ConsoleWork["failureCode"];
  requestAction?: ConsoleRequestAction;
  rawText?: string;
};
