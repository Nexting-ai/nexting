#!/usr/bin/env bash
# Run from the repository root. Use the exact lock at the checked-out commit.
set -euo pipefail
output=${1:?Specify a new or empty destination directory}
mkdir -p "$output"
output=$(cd "$output" && pwd)
revision=$(git rev-parse HEAD)
echo "$revision" > "$output/commit.txt"
scratch=$(mktemp -d)
trap 'rm -r "$scratch"' EXIT
git ls-files -z -- '*/package-lock.json' | while IFS= read -r -d '' lock; do
  dir=${lock%/package-lock.json}
  name=${dir//\//-}
  (
    mkdir "$scratch/$name"
    cp "$dir/package.json" "$lock" "$scratch/$name/"
    cd "$scratch/$name"
    # npm requires a version to construct a package URL. Only the unversioned
    # private workspace root receives a synthetic version in this temporary copy.
    node - "$revision" <<'JS'
const fs = require("node:fs");
const root = require("./package.json");
const lock = require("./package-lock.json");
if (root.private && !root.version && !lock.packages[""].version) {
  root.version = lock.version = lock.packages[""].version = "0.0.0-git." + process.argv[2];
  fs.writeFileSync("package.json", JSON.stringify(root));
  fs.writeFileSync("package-lock.json", JSON.stringify(lock));
}
JS
    npm sbom --ignore-scripts --package-lock-only --sbom-format=cyclonedx > "$output/$name.cdx.json"
  )
done
