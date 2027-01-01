#!/bin/sh
set -eu
# Xcode opened from Finder may not inherit the login shell's PATH. Prefer
# the developer's explicit executable, then PATH and standard macOS installs.
export PATH="${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin"
node_bin=${NODE_BINARY:-node}
if ! command -v "$node_bin" >/dev/null 2>&1; then
  echo 'error: Node.js is unavailable. Set NODE_BINARY to the full path of your Node.js executable in Xcode Build Settings.' >&2
  exit 1
fi

WEB="$SRCROOT/../web"
[ -f "$WEB/build-native.mjs" ] || WEB="$SRCROOT/../../web"
cd "$WEB"
export COMMUNITY_MOBILE=0
if [ "$TARGET_NAME" = NextingCommunity ]; then export COMMUNITY_MOBILE=1; fi
exec "$node_bin" build-native.mjs "$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/SessionProtocol.js"
