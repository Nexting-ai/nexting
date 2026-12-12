#!/bin/sh
# Source checkouts rebuild on every install. Release archives include the bundle.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
action=install
dry=
for option in "$@"; do
  case "$option" in
    --dry-run) dry=--dry-run ;;
    --uninstall) action=uninstall ;;
    *) echo "unknown option: $option" >&2; exit 2 ;;
  esac
done
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>=24||(a===22&&b>=13)?0:1)' \
  || { echo "Node.js 22.13+ (22.x) or 24+ is required." >&2; exit 1; }

bundle="$here/mcp"
if [ ! -f "$bundle/nexting-mcp.mjs" ]; then
  packages="$here/../../packages"
  bundle="$packages/mcp/dist"
  [ -f "$packages/mcp/build.mjs" ] || { echo "Run the installer from a Nexting checkout or release archive." >&2; exit 1; }
  # Never run an old checkout's cached uninstaller: it may delete an entire skill directory.
  if [ "$action" = uninstall ]; then
    installed=${NEXTING_INSTALL_HOME:-"$HOME/.nexting"}
    if node -e '
      const fs = require("node:fs"), crypto = require("node:crypto");
      const root = require("node:path").resolve(process.argv[1]);
      const file = root + "/mcp/nexting-mcp.mjs";
      try {
        const receipt = JSON.parse(fs.readFileSync(root + "/mcp-install.json", "utf8"));
        const digest = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
        if (receipt.version === 1 && receipt.files[file] === digest) process.exit(0);
      } catch {}
      process.exit(1);
    ' "$installed"; then
      exec node "$installed/mcp/nexting-mcp.mjs" uninstall $dry
    fi
  fi
  if [ -n "$dry" ]; then
    echo "Would build the scheduler and MCP server, then run nexting-mcp $action."
    exit 0
  fi
  echo "Building the MCP server from the current checkout..."
  npm --prefix "$packages/harness" ci
  npm --prefix "$packages/harness" run build
  npm --prefix "$packages/bridge/cc-bridge" ci
  npm --prefix "$packages/mcp" ci
  npm --prefix "$packages/mcp" run build
  if revision=$(git -C "$here" rev-parse --short HEAD 2>/dev/null); then
    echo "Built from checkout at $revision."
  fi
fi
exec node "$bundle/nexting-mcp.mjs" "$action" $dry
