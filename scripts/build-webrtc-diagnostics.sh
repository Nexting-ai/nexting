#!/bin/bash
# Opt-in diagnostic build, same pinned source/recipe as the shipped framework.
# Adds EventLog protobuf support; arm64 Mac + iPhone only. No installation.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# The remote-control package sits in a different folder in each repository.
WEBRTC="$ROOT/remote/WebRTC"
[[ -d "$WEBRTC" ]] || WEBRTC="$ROOT/packages/remote-protocol/WebRTC"
RECIPE="${1:?Usage: build-webrtc-diagnostics.sh PINNED_RECIPE_DIRECTORY OUTPUT_DIRECTORY}"
OUT="${2:?output directory required}"
[[ "$(git -C "$RECIPE" rev-parse HEAD)" == "$(cat "$WEBRTC/webrtc-build.version")" ]]
SRC="$RECIPE/build/_source/apple_prefixed/webrtc/src"
[[ "$(git -C "$SRC" rev-parse HEAD)" == "$(cat "$WEBRTC/webrtc.version")" ]]
export PATH="$RECIPE/build/_source/apple_prefixed/depot_tools:$PATH"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
/usr/bin/python3 "$ROOT/scripts/remote-diagnostics/patch_webrtc.py" "$SRC"
/usr/bin/python3 "$ROOT/scripts/apply-webrtc-patches.py" "$SRC"
COMMON='enable_dsyms=false enable_libaom=true enable_stripping=true ios_enable_code_signing=false is_component_build=false is_debug=false rtc_build_examples=false rtc_enable_protobuf=true rtc_enable_symbol_export=true rtc_include_dav1d_in_internal_decoder_factory=true rtc_include_tests=false rtc_libvpx_build_vp9=true rtc_use_h264=false treat_warnings_as_errors=true use_rtti=true'
cd "$SRC"
gn gen "$OUT/mac" --args="$COMMON target_os=\"mac\" target_cpu=\"arm64\" mac_deployment_target=\"10.15\""
ninja -C "$OUT/mac" mac_framework_bundle -j 6
gn gen "$OUT/ios" --args="$COMMON target_os=\"ios\" target_environment=\"device\" target_cpu=\"arm64\" ios_deployment_target=\"13.0\""
ninja -C "$OUT/ios" ios_framework_bundle -j 6
xcodebuild -create-xcframework -framework "$OUT/mac/LiveKitWebRTC.framework" -framework "$OUT/ios/LiveKitWebRTC.framework" -output "$OUT/LiveKitWebRTC.xcframework"
/usr/bin/python3 - "$ROOT" "$WEBRTC" "$OUT" <<'PY'
import hashlib,json,sys
from pathlib import Path
root,webrtc,out=map(Path,sys.argv[1:]);framework=out/'LiveKitWebRTC.xcframework'
files={str(f.relative_to(framework)):hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted(framework.rglob('*')) if f.is_file()}
(out/'manifest.json').write_text(json.dumps({'source':(webrtc/'webrtc.version').read_text().strip(),'recipe':(webrtc/'webrtc-build.version').read_text().strip(),'protobuf':True,'productPatches':{f.name:hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted((webrtc/'patches').glob('*.patch'))},'diagnosticPatchSha256':hashlib.sha256((root/'scripts/remote-diagnostics/patch_webrtc.py').read_bytes()).hexdigest(),'platforms':['mac-arm64','ios-arm64'],'files':files},sort_keys=True,indent=2))
PY
