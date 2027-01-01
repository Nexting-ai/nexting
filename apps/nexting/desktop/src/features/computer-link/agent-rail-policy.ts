import { type AgentSession, type Engine } from "../agent-control/agent-model";
import { sidebarTitle } from "../agent-control/catalog-policy";

/** Port of NextingComputerAgentRailPolicy.swift + AgentControlCenterModel.computerAgentTiles. */
export type AgentId = "claude" | "codex" | "cursor" | "grok" | "opencode" | "kimi" | "dsh" | "antigravity" | "pi";

const NAMES: Readonly<Record<AgentId, string>> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", grok: "Grok", opencode: "OpenCode", kimi: "Kimi Code", dsh: "DeepSeek Harness", antigravity: "Antigravity", pi: "Pi" };
export const agentDisplayName = (id: AgentId) => NAMES[id];

const ENCRYPTED = "e2e:v1:";
const safe = (value: string | undefined | null) => (value && !value.startsWith(ENCRYPTED) ? value : null);

/** Same name the session picker shows (`sidebarTitle`); encrypted names stay hidden. */
export function sessionDisplayTitle(engine: Engine, session: AgentSession): string {
  return safe(session.displayName) ? sidebarTitle(engine, session) : session.key.slice(0, 8);
}
