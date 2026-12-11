import { selfHostedProfileEnabled } from "../../bridge-profile.js";

/** A self-hosted bridge runs the user's own Grok with the user's own login and
 * MCP configuration, but never touches state shared with the official Nexting
 * bridge or the user's TUI: it does not rewrite ~/.grok/config.toml
 * (`use_leader`), never probes, starts or attaches to the shared leader
 * (~/.grok/leader.sock), and owns a private `grok agent --no-leader stdio`. */
export function grokSelfhostProfile(env: NodeJS.ProcessEnv = process.env): boolean {
  return selfHostedProfileEnabled() || selfHostedProfileEnabled(env);
}

export const GROK_SESSION_ACTIVE_ELSEWHERE = "grok_session_active_elsewhere";
export const GROK_SESSION_ACTIVE_ELSEWHERE_MESSAGE =
  "这个 Grok 会话正在这台电脑的其他地方运行（终端或 Nexting）。请在那里继续，或先结束它再从这里继续；这里仍可查看历史。";

/** Shared-leader operations are official-profile only. */
export function assertGrokSharedLeaderAllowed(env?: NodeJS.ProcessEnv): void {
  if (grokSelfhostProfile(env)) throw new Error("selfhost_grok_shared_leader_forbidden");
}

export function grokAcpArgs(env?: NodeJS.ProcessEnv): string[] {
  return grokSelfhostProfile(env) ? ["agent", "--no-leader", "stdio"] : ["agent", "--leader", "stdio"];
}
