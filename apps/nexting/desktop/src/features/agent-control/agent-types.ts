// Shared desktop engine and bridge presentation types.
import type { EngineName } from "../../lib/desktop-ipc";

export type Engine = EngineName;

export type AgentSession = {
  ccTurn?: { status: string; waiting?: string | null } | null;
  origin?: "desktop" | "bridge" | "cli" | "vscode" | null;
  sourceDeviceId?: string | null;
  source?: "kap" | "rpc" | "tui-extension" | "external";
  readOnly?: boolean;
  nativeSessionId?: string;
  owner?: { serverId: string; startedAt: string };
  key: string;
  displayName: string;
  status: string;
  cwd: string;
  projectPath: string;
  totalMessages: number;
  updatedAt?: string;
  lastAgentMessageAt?: string;
  lastActiveAt?: string;
  live?: boolean;
  controllable?: boolean;
  openIn?: string;
  nameSource?: string;
  pinned?: boolean;
  pinnedPosition?: number;
  projectPosition?: number | null;
  projectPinned?: boolean;
  appChat?: boolean;
  recencyAt?: string | null;
  e2eKeyRevision?: number | null;
  projectId?: string;
  projectRoot?: string;
  archived?: boolean;
  activeFlags?: string[];
  gitBranch?: string;
  presence?: string;
  activity?: string;
  resumeId?: string;
  repositoryId?: string;
  repositoryName?: string;
  snapshotPosition?: number;
  surface?: string;
  parentHandle?: string;
};
