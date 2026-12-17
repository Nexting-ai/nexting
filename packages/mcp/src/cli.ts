import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SchedulerConnection } from "./connection.js";
import { runInstallCommand } from "./install.js";
import { createNextingMcpServer } from "./server.js";
import { agentReadiness, COMPUTER_AGENTS } from "../../bridge/cc-bridge/src/selfhost/agent-readiness.js";
import { SELF_HOSTED_STATE_ENV } from "../../bridge/cc-bridge/src/bridge-profile.js";
import { defaultSchedulerHome } from "../../bridge/cc-bridge/src/selfhost/scheduler-local-client.js";
import { resolveCli } from "../../bridge/cc-bridge/src/cli-paths.js";
import path from "node:path";

const HELP = `nexting-mcp: MCP server (stdio) and installer for the Nexting scheduler.

Usage:
  nexting-mcp                     Run the stdio MCP server (default)
  nexting-mcp doctor              Check local files, registrations and sign-in hints without calling a model
  nexting-mcp install [--dry-run] Install the MCP server & skill and register with Claude Code / Codex
  nexting-mcp uninstall [--dry-run] Remove the installed MCP server & skill

Manual registration:
  claude mcp add --scope user nexting -- node /path/to/nexting-mcp.mjs
  codex mcp add nexting -- node /path/to/nexting-mcp.mjs

Environment:
  NEXTING_ORIGIN_SESSION_KEY  Stable key for a single conversation (or use CODEX_THREAD_ID / CLAUDE_SESSION_ID)
  NEXTING_MCP_SHARED_PROCESS=1 Require a trusted per-transport server binding
  NEXTING_MCP_AGENT           Name this agent signs decisions and pledges with (default: the MCP client's name)
  NEXTING_MCP_APPROVALS=on    Enable forwarding trusted one-time confirmations
  NEXTING_SCHEDULER_HOME      Where the local scheduler keeps its ledger (default ~/.nexting-harness)
  NEXTING_SCHEDULER_HOST      Path of the scheduler host program (default: next to this file)
  NEXTING_INSTALL_HOME        Where install/uninstall places MCP files (default ~/.nexting)
`;

// Some Mac installations only have the CLI bundled with the desktop app.
// Keep shell commands first and never auto-register arbitrary custom paths.
function bundledCodex(): string | undefined {
  if (process.platform !== "darwin" || process.env.NEXTING_SKIP_CLI_REGISTER === "1") return;
  try {
    const cli = resolveCli("codex");
    if (cli.source === "automatic" && /^\/Applications\/(ChatGPT|Codex)\.app\//.test(cli.path)) return cli.path;
  } catch { /* The CLI is optional. Doctor reports invalid selections. */ }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }
  const command = args[0];
  if (command === "doctor") {
    const { registered } = runInstallCommand({ mode: "doctor", dryRun: false, codexFallback: bundledCodex() });
    const env = { ...process.env, [SELF_HOSTED_STATE_ENV]: path.join(defaultSchedulerHome(), "scheduler") };
    let loginHints = 0;
    for (const { id } of COMPUTER_AGENTS) {
      const check = agentReadiness(id, { env });
      if (check.state === "not_installed") {
        if (check.reason !== "cli_not_found") console.log([check.detail, ...(check.fix ?? [])].join(" "));
        continue;
      }
      if (check.signIn === "signed_in") loginHints++;
      const signIn = check.signIn === "signed_in" ? "login evidence found" :
        check.signIn === "login_required" ? "open the CLI and sign in" : "sign-in unknown, check in the CLI";
      const client = id === "cc" || id === "codex";
      const registration = !client ? "" : registered.includes(check.name) ? "MCP registered, "
        : "no managed MCP registration, check the client or rerun the installer, ";
      console.log(check.name + ": installed, " + registration + signIn + ".");
    }
    if (loginHints < 2) console.log("Could not confirm two local sign-ins. Check the CLIs you want to use.");
    console.log("Local checks only. A new chat must load Nexting. Logins, network access and quota have not been tested.");
    return;
  }
  if (command === "install" || command === "uninstall") {
    const dryRun = args.includes("--dry-run");
    runInstallCommand({ mode: command, dryRun, codexFallback: bundledCodex() });
    return;
  }
  const agentName = process.env.NEXTING_MCP_AGENT?.trim() || undefined;
  const connection = new SchedulerConnection({ clientName: agentName ?? "mcp" });
  const server = createNextingMcpServer({ connection, agentName, approvals: process.env.NEXTING_MCP_APPROVALS === "on" });
  const close = () => {
    connection.close();
    void server.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  process.stdin.once("close", close);
  await server.connect(new StdioServerTransport());
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  if (process.argv[2] === "install" && ["EACCES", "EPERM"].includes(error?.code)) {
    process.stderr.write("Check write access to the directory above and rerun the installer as the same user.\n");
  }
  process.exit(1);
});
