#!/usr/bin/env bash
# Native congestion, pacing and recovery regressions. Builds tests only.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SOURCE="${1:?Usage: test-webrtc-screen-recovery.sh PINNED_WEBRTC_SOURCE OUTPUT_DIRECTORY}"
OUTPUT="${2:?output directory required}"
[[ "$SOURCE" == /* && "$OUTPUT" == /* ]] || {
  echo "Source and output must be absolute paths" >&2
  exit 64
}
PYTHON="$(command -v python3)"
NINJA="$(command -v ninja)"
"$PYTHON" "$ROOT/scripts/apply-webrtc-patches.py" "$SOURCE"
export PATH="$(dirname "$(dirname "$SOURCE")")/depot_tools:$PATH"
COMMON='enable_dsyms=false enable_libaom=true enable_stripping=false ios_enable_code_signing=false is_component_build=false is_debug=false rtc_build_examples=false rtc_enable_protobuf=false rtc_enable_symbol_export=true rtc_include_dav1d_in_internal_decoder_factory=true rtc_include_tests=false rtc_libvpx_build_vp9=true rtc_use_h264=false treat_warnings_as_errors=true use_rtti=true use_clang_modules=false use_custom_libcxx=false use_custom_libcxx_for_host=false use_lld=false'
cd "$SOURCE"
"$SOURCE/buildtools/mac/gn" gen "$OUTPUT" --script-executable="$PYTHON" \
  --args="$COMMON target_os=\"mac\" target_cpu=\"arm64\" mac_deployment_target=\"13.0\""
"$NINJA" -C "$OUTPUT" nexting_screen_recovery_unittests nexting_alr_delay_unittests \
  nexting_outage_restart_unittests -j 6
"$OUTPUT/nexting_screen_recovery_unittests"
"$OUTPUT/nexting_alr_delay_unittests"
"$OUTPUT/nexting_outage_restart_unittests"
