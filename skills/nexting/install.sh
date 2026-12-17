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
command -v node >/dev/null 2>&1 || { echo "Node.js was not found. Install Node.js 22.13+ (22.x) or 24+ and reopen the terminal." >&2; exit 1; }
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>=24||(a===22&&b>=13)?0:1)' \
  || { echo "Node.js 22.13+ (22.x) or 24+ is required." >&2; exit 1; }

bundle="$here/mcp"
if [ -d "$bundle" ] || [ -f "$here/manifest.json" ]; then
  # Check the extracted files before executing the bundle or changing a profile.
  node -e '
    const fs = require("node:fs"), crypto = require("node:crypto");
    process.chdir(process.argv[1]);
    try {
      const files = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
      const names = ["install.sh", "SKILL.md", "mcp/nexting-mcp.mjs",
        "mcp/nexting-scheduler-host.mjs", "mcp/nexting-scheduler-core.mjs", "mcp/nexting-pi-mcp.mjs",
        ...fs.readdirSync("scenes").filter(name => name.endsWith(".md")).map(name => "scenes/" + name)];
      if (names.length !== Object.keys(files).length || !fs.lstatSync("mcp").isDirectory() ||
          !fs.lstatSync("scenes").isDirectory()) throw Error();
      for (const name of names) {
        if (!fs.lstatSync(name).isFile() ||
            files[name] !== crypto.createHash("sha256").update(fs.readFileSync(name)).digest("hex")) throw Error();
      }
    } catch {
      console.error("Incomplete or changed Nexting package. Download it again and extract into a new folder. No settings were changed.");
      process.exit(1);
    }
  ' "$here"
  echo "Verified the prebuilt Nexting package. Skipping dependency downloads and build."
else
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
  command -v npm >/dev/null 2>&1 || { echo "npm is required to build from source. Install npm with Node.js and rerun this command." >&2; exit 1; }
  build_stage() {
    step=$1
    shift
    echo "$step..."
    npm "$@" || {
      status=$?
      echo "$step failed. Check the npm error above, then rerun this command. No MCP registration was changed." >&2
      exit "$status"
    }
  }
  # Limit concurrent downloads on cold installs. Keep retries short and reuse
  # verified cache entries. Respect explicit npm environment overrides.
  export npm_config_maxsockets=${npm_config_maxsockets:-4}
  export npm_config_fetch_retries=${npm_config_fetch_retries:-3}
  export npm_config_fetch_retry_mintimeout=${npm_config_fetch_retry_mintimeout:-1500}
  export npm_config_fetch_retry_maxtimeout=${npm_config_fetch_retry_maxtimeout:-12000}
  export npm_config_fetch_timeout=${npm_config_fetch_timeout:-60000}
  build_stage "[1/5] Installing scheduler dependencies" --prefix "$packages/harness" ci --prefer-offline
  build_stage "[2/5] Building the scheduler" --prefix "$packages/harness" run build
  build_stage "[3/5] Installing agent bridge dependencies" --prefix "$packages/bridge/cc-bridge" ci --prefer-offline
  build_stage "[4/5] Installing MCP dependencies" --prefix "$packages/mcp" ci --prefer-offline
  build_stage "[5/5] Building the MCP server" --prefix "$packages/mcp" run build
  if revision=$(git -C "$here" rev-parse --short HEAD 2>/dev/null); then
    echo "Built from checkout at $revision."
  fi
fi
exec node "$bundle/nexting-mcp.mjs" "$action" $dry
