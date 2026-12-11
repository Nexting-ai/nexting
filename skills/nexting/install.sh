#!/bin/sh
# Installs the Nexting skill and its MCP server for the agents on this computer.
#   sh skills/nexting/install.sh            build if needed, install, register
#   sh skills/nexting/install.sh --dry-run  show what would happen
#   sh skills/nexting/install.sh --uninstall
# Environment: NEXTING_INSTALL_HOME (default ~/.nexting), HOME for the agents' folders.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
source_root=$(CDPATH= cd -- "$here/../.." && pwd)
install_home=${NEXTING_INSTALL_HOME:-"$HOME/.nexting"}
mcp_home="$install_home/mcp"
skill_home="$HOME/.agents/skills/nexting"
server="$mcp_home/nexting-mcp.mjs"
dry_run=0
uninstall=0
for argument in "$@"; do
  case "$argument" in
    --dry-run) dry_run=1 ;;
    --uninstall) uninstall=1 ;;
    *) echo "unknown option: $argument" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
run() {
  if [ "$dry_run" -eq 1 ]; then say "would run: $*"; else "$@"; fi
}

if [ "$uninstall" -eq 1 ]; then
  if command -v claude >/dev/null 2>&1; then run claude mcp remove --scope user nexting || true; fi
  if command -v codex >/dev/null 2>&1; then run codex mcp remove nexting || true; fi
  [ -L "$HOME/.claude/skills/nexting" ] && run rm "$HOME/.claude/skills/nexting"
  run rm -rf "$skill_home" "$mcp_home"
  say "Removed. The scheduler's ledger in ~/.nexting-harness is kept; delete it yourself if you want it gone."
  exit 0
fi

command -v node >/dev/null 2>&1 || { echo "Node.js 22.13 or newer is required." >&2; exit 1; }
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' \
  || { echo "Node.js 22.13 or newer is required (found $(node -v))." >&2; exit 1; }

# The MCP server is two bundled files. Use the ones shipped beside this script
# (a release package), else the ones already built in the source, else build.
if [ -f "$here/mcp/nexting-mcp.mjs" ]; then
  bundle="$here/mcp"
else
  mcp_dir=$(find "$source_root" -maxdepth 2 -type d -name mcp -not -path '*/node_modules/*' -exec test -f '{}/build.mjs' ';' -print | head -n 1)
  [ -n "$mcp_dir" ] || { echo "Could not find the MCP server source next to this skill." >&2; exit 1; }
  bundle="$mcp_dir/dist"
  if [ ! -f "$bundle/nexting-mcp.mjs" ]; then
    say "Building the MCP server (first time only)..."
    packages=$(dirname "$mcp_dir")
    run npm --prefix "$packages/harness" ci
    run npm --prefix "$packages/harness" run build
    run npm --prefix "$packages/bridge/cc-bridge" ci
    run npm --prefix "$mcp_dir" ci
    run npm --prefix "$mcp_dir" run build
  fi
fi

run mkdir -p "$mcp_home" "$skill_home"
run cp "$bundle/nexting-mcp.mjs" "$bundle/nexting-scheduler-host.mjs" "$bundle/nexting-scheduler-core.mjs" "$mcp_home/"
run cp -R "$here/SKILL.md" "$here/scenes" "$skill_home/"

registered=""
if command -v claude >/dev/null 2>&1; then
  run mkdir -p "$HOME/.claude/skills"
  run ln -sfn "$skill_home" "$HOME/.claude/skills/nexting"
  run claude mcp remove --scope user nexting >/dev/null 2>&1 || true
  run claude mcp add --scope user nexting -- node "$server"
  registered="$registered Claude Code"
fi
if command -v codex >/dev/null 2>&1; then
  run codex mcp remove nexting >/dev/null 2>&1 || true
  run codex mcp add nexting -- node "$server"
  registered="$registered Codex"
fi

say ""
say "Installed: $server"
say "Skill:     $skill_home"
if [ -n "$registered" ]; then
  say "Registered with:$registered. Start a new conversation and say, for example: \"let Codex do this part\"."
else
  say "No Claude Code or Codex command was found. Add this MCP server to your agent by hand:"
  say "  node $server"
fi
