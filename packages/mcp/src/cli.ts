import { isSchedulerEngine } from "../../harness/dist/portable/engines.js";
import { teamBoard } from "./team.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SchedulerConnection } from "./connection.js";
import { runInstallCommand } from "./install.js";
import { createNextingMcpServer } from "./server.js";

const HELP = `nexting-mcp: MCP server (stdio) and installer for the Nexting scheduler.

Usage:
  nexting-mcp                     Run the stdio MCP server (default)
  nexting-mcp status [--refresh [engine]] Print the local team and usage as JSON
  nexting-mcp install [--dry-run] Install the MCP server & skill and register with Claude Code / Codex
  nexting-mcp uninstall [--dry-run] Remove the installed MCP server & skill

Manual registration:
  claude mcp add --scope user nexting -- node /path/to/nexting-mcp.mjs
  codex mcp add nexting -- node /path/to/nexting-mcp.mjs

Environment:
  NEXTING_MCP_AGENT           Name this agent signs decisions and pledges with (default: the MCP client's name)
  NEXTING_MCP_APPROVALS=off   Leave out the tool that passes on approval answers
  NEXTING_SCHEDULER_HOME      Where the local scheduler keeps its ledger (default ~/.nexting-harness)
  NEXTING_SCHEDULER_HOST      Path of the scheduler host program (default: next to this file)
  NEXTING_INSTALL_HOME        Where install/uninstall places MCP files (default ~/.nexting)
`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }
  const command = args[0];
  if (command === "install" || command === "uninstall") {
    const dryRun = args.includes("--dry-run");
    runInstallCommand({ mode: command, dryRun });
    return;
  }
  const agentName = process.env.NEXTING_MCP_AGENT?.trim() || undefined;
  const connection = new SchedulerConnection({ clientName: agentName ?? "mcp" });
  if (command === "status") {
    const engine = args[2];
    if ((args.length > 1 && args[1] !== "--refresh") || args.length > 3 ||
        (engine !== undefined && !isSchedulerEngine(engine))) throw new Error("Usage: nexting-mcp status [--refresh [engine]]");
    try {
      const board = await teamBoard(connection, { refresh: args[1] === "--refresh", engine });
      process.stdout.write(JSON.stringify(board, null, 2) + "\n");
    } finally { connection.close(); }
    return;
  }
  const server = createNextingMcpServer({ connection, agentName, approvals: process.env.NEXTING_MCP_APPROVALS !== "off" });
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
  process.exit(1);
});
