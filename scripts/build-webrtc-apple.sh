#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The remote-control package sits in a different folder in each repository.
webrtc="$repo_root/remote/WebRTC"
[[ -d "$webrtc" ]] || webrtc="$repo_root/packages/remote-protocol/WebRTC"
source_pin="$(tr -d '[:space:]' < "$webrtc/webrtc.version")"
recipe_pin="$(tr -d '[:space:]' < "$webrtc/webrtc-build.version")"
checkout=""
recipe=""
output=""
verify_only=false

usage() {
  echo "usage: $0 [--checkout ABSOLUTE_WEBRTC_SRC] [--recipe ABSOLUTE_WEBRTC_BUILD] [--output ABSOLUTE_XCFRAMEWORK] [--verify-only]"
}

while (($#)); do
  case "$1" in
    --checkout)
      checkout="${2:-}"
      shift 2
      ;;
    --recipe)
      recipe="${2:-}"
      shift 2
      ;;
    --output)
      output="${2:-}"
      shift 2
      ;;
    --verify-only)
      verify_only=true
      shift
      ;;
    *)
      usage
      exit 64
      ;;
  esac
done

require_absolute() {
  local name="$1"
  local path="$2"
  if [[ -n "$path" && "$path" != /* ]]; then
    echo "$name must be an absolute path" >&2
    usage
    exit 64
  fi
}

verify_revision() {
  local label="$1"
  local path="$2"
  local expected="$3"
  if [[ ! -d "$path/.git" ]]; then
    echo "$label checkout not found: $path" >&2
    exit 66
  fi
  local actual
  actual="$(git -C "$path" rev-parse HEAD)"
  if [[ "$actual" != "$expected" ]]; then
    echo "$label revision mismatch: expected $expected, found $actual" >&2
    exit 65
  fi
  if [[ -n "$(git -C "$path" status --short --untracked-files=no)" ]]; then
    echo "$label checkout has tracked modifications: $path" >&2
    exit 65
  fi
  echo "$label revision verified: $expected"
}

artifact_hash() {
  local artifact="$1"
  (
    cd "$(dirname "$artifact")"
    {
      find "$(basename "$artifact")" -type f -print
      find "$(basename "$artifact")" -type l -print
    } |
      LC_ALL=C sort |
      while IFS= read -r file; do
        if [[ -L "$file" ]]; then
          echo "link  $file -> $(readlink "$file")"
        else
          shasum -a 256 "$file"
        fi
      done |
      shasum -a 256 |
      awk '{print $1}'
  )
}

verify_artifact() {
  local artifact="$1"
  local expected="${WEBRTC_EXPECTED_SHA256:-}"
  if [[ ! -e "$artifact" ]]; then
    echo "WebRTC artifact not found: $artifact" >&2
    exit 66
  fi
  if [[ -z "$expected" ]]; then
    echo "WEBRTC_EXPECTED_SHA256 is required when verifying an artifact" >&2
    exit 65
  fi
  local actual_hash
  actual_hash="$(artifact_hash "$artifact")"
  if [[ "$actual_hash" != "$expected" ]]; then
    echo "WebRTC artifact hash mismatch" >&2
    exit 65
  fi
  echo "WebRTC artifact verified: $actual_hash"
}

verify_recipe_metadata() {
  local version_file="$recipe/build/VERSION"
  local build_script="$recipe/build/build.apple_prefixed.sh"
  if [[ ! -f "$version_file" || ! -x "$build_script" ]]; then
    echo "Pinned apple_prefixed build recipe is incomplete: $recipe" >&2
    exit 66
  fi
  local declared_source
  declared_source="$(
    sed -n 's/^WEBRTC_COMMIT=//p' "$version_file" | tr -d '[:space:]'
  )"
  if [[ "$declared_source" != "$source_pin" ]]; then
    echo "Build recipe source mismatch: expected $source_pin, found $declared_source" >&2
    exit 65
  fi
  if ! rg -q 'apple_prefixed.*LiveKit|LiveKit.*prefix' \
    "$build_script" "$recipe/build/apple/xcframework.sh"; then
    echo "Build recipe does not produce the LiveKit-prefixed framework" >&2
    exit 65
  fi
  echo "Build recipe maps to WebRTC source: $source_pin"
}

require_absolute "--checkout" "$checkout"
require_absolute "--recipe" "$recipe"
require_absolute "--output" "$output"

if [[ -n "$checkout" ]]; then
  verify_revision "WebRTC source" "$checkout" "$source_pin"
fi
if [[ -n "$recipe" ]]; then
  verify_revision "WebRTC build recipe" "$recipe" "$recipe_pin"
  verify_recipe_metadata
fi

if [[ "$verify_only" == true ]]; then
  if [[ -z "$checkout" && -z "$recipe" && -z "$output" ]]; then
    echo "Pinned WebRTC source: $source_pin"
    echo "Pinned WebRTC build recipe: $recipe_pin"
  fi
  if [[ -n "$output" ]]; then
    verify_artifact "$output"
  fi
  exit 0
fi

if [[ -z "$recipe" || -z "$output" ]]; then
  usage
  exit 64
fi
if [[ -e "$output" || -e "$output.manifest.json" ]]; then
  echo "Refusing to overwrite existing output or manifest: $output" >&2
  exit 73
fi
for command in git python3 xcodebuild rg shasum; do
  command -v "$command" >/dev/null || {
    echo "Missing required command: $command" >&2
    exit 69
  }
done

provenance_snapshot="$(mktemp "${TMPDIR:-/tmp}/nexting-webrtc-provenance.XXXXXX")"
trap 'rm -f "$provenance_snapshot"' EXIT
record_provenance() {
  /usr/bin/python3 - "$webrtc" <<'PY'
import hashlib, json, sys
from pathlib import Path
pins = Path(sys.argv[1])
print(json.dumps({
    "source": (pins / "webrtc.version").read_text().strip(),
    "recipe": (pins / "webrtc-build.version").read_text().strip(),
    "productPatches": {p.name: hashlib.sha256(p.read_bytes()).hexdigest()
                       for p in sorted((pins / "patches").glob("*.patch"))},
}, sort_keys=True))
PY
}
record_provenance > "$provenance_snapshot"

# Fetch and prefix using the pinned recipe, then apply the reviewed product
# patches before the recipe compiles any Apple slice.
(
  cd "$recipe/build"
  python3 run.py build apple_prefixed --commit "$source_pin" --webrtc-fetch
  /usr/bin/python3 "$repo_root/scripts/apply-webrtc-patches.py" \
    "$recipe/build/_source/apple_prefixed/webrtc/src"
  export PATH="$recipe/build/_source/apple_prefixed/depot_tools:$PATH"
  mkdir -p _package/apple_prefixed
  bash apple/xcframework.sh release _source/apple_prefixed/webrtc/src _package/apple_prefixed LiveKit
)

if [[ "$(record_provenance)" != "$(cat "$provenance_snapshot")" ]]; then
  echo "WebRTC pins or product patches changed during the build; refusing to label this artifact" >&2
  exit 65
fi

built_artifact="$recipe/build/_package/apple_prefixed/LiveKitWebRTC.xcframework"
if [[ ! -d "$built_artifact" ]]; then
  echo "Pinned recipe did not produce LiveKitWebRTC.xcframework" >&2
  exit 70
fi
mkdir -p "$(dirname "$output")"
cp -R "$built_artifact" "$output"

# Keep the patch/file provenance beside every source-built SDK. Device delivery
# verifies this manifest and the actual framework embedded by Xcode.
/usr/bin/python3 - "$provenance_snapshot" "$output" <<'PY'
import hashlib, json, sys
from pathlib import Path
snapshot, framework = map(Path, sys.argv[1:])
digest = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
manifest = json.loads(snapshot.read_text())
manifest["files"] = {str(p.relative_to(framework)): digest(p)
                     for p in sorted(framework.rglob("*")) if p.is_file()}
with Path(str(framework) + ".manifest.json").open("x") as output:
    json.dump(manifest, output, indent=2, sort_keys=True)
    output.write("\n")
PY

if [[ -z "${WEBRTC_EXPECTED_SHA256:-}" ]]; then
  echo "$(artifact_hash "$output")  LiveKitWebRTC.xcframework"
  echo "Record this tree hash in release provenance, then rerun with WEBRTC_EXPECTED_SHA256."
else
  verify_artifact "$output"
fi
