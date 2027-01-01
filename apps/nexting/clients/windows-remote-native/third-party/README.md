# No-device WebRTC SDK

Windows remote system audio uses a custom build of the same upstream sources:

| Input | Revision |
| --- | --- |
| `webrtc-sdk/libwebrtc` | `557808919a58fb93b0569d7e0d149312db637a91` (`m144.7559.09`) |
| `webrtc-sdk/webrtc` | `b1800a61db8320af5c14456c13622d8b85b1ed39` |
| Chromium `depot_tools` | `21ae2d24f8ee0ca3459bda416129d7791c4313f1` |

`libwebrtc-no-audio-devices.patch` adds the static exported factory
`CreateRTCPeerConnectionFactoryWithoutAudioDevices`. It selects `kDummyAudio`
instead of a Windows ADM, rejects failed dummy creation before WebRTC can
substitute a platform ADM, and disables peer recording/playout before SDP.
WebRTC's null audio poller still decodes incoming audio to in-memory sinks.
The original factory and public virtual interfaces retain their upstream ABI.
The worker links only the new export; an upstream DLL cannot silently substitute.

Disabling recording alone is insufficient: the pinned audio state initializes
recording when a send stream is added. The dummy ADM is the no-microphone boundary.
`tests/audio-phase0.ps1` reproduces the microphone opening with the original SDK.

## Rebuild locally

Prerequisites: Windows x64, VS 2022 C++ build tools, Windows SDK 10.0.26100.0
including Debugging Tools, Git, Python 3 and sufficient disk space. Use a new
build directory outside the application checkout. Keep dependency access/proxy
configuration in the local environment; never put credentials in scripts.

1. Check out the pinned `depot_tools` revision and add it to `PATH`.
   Set `DEPOT_TOOLS_UPDATE=0`, `DEPOT_TOOLS_WIN_TOOLCHAIN=0`,
   `GYP_MSVS_VERSION=2022`, `GYP_MSVS_OVERRIDE_PATH` and `vs2022_install` to the
   installed VS location. Set `WINDOWSSDKDIR` if using a non-default SDK root.
2. Create `.gclient` in the build directory:

   ```python
   solutions = [{
       'name': 'src',
       'url': 'https://github.com/webrtc-sdk/webrtc.git@b1800a61db8320af5c14456c13622d8b85b1ed39',
       'deps_file': 'DEPS', 'managed': False,
       'custom_deps': {}, 'custom_vars': {},
   }]
   target_os = ['win']
   ```

3. Run `gclient sync --no-history --nohooks --jobs=8`. A system Python can run
   `depot_tools/gclient.py` directly. On Windows, depot_tools also expects
   `git.bat`; use its normal bootstrap or a local shim to the installed Git.
4. Clone `https://github.com/webrtc-sdk/libwebrtc.git` into `src/libwebrtc` and
   check out the pinned wrapper revision. From `src`, apply its upstream
   `patches/custom_audio_source_m144.patch` and
   `patches/add_libwebrtc_build_target.patch`. From `src/libwebrtc`, apply this
   repository's `libwebrtc-no-audio-devices.patch`.
5. Generate the timestamp with
   `python build/util/lastchange.py --filter=. --source-dir . -o build/util/LASTCHANGE`
   from `src`. The filter is explicit because the pinned fork commit has no
   Chromium `Change-Id` footer. Download the RC compiler with the pinned
   `build/toolchain/win/rc/win/rc.exe.sha1` using the DEPS `rc_win` hook.
6. Create `src/out-x64-release/args.gn`:

   ```gn
   is_debug=false
   is_clang=true
   target_cpu="x64"
   use_custom_libcxx=false
   rtc_libvpx_build_vp9=true
   enable_libaom=true
   rtc_include_tests=false
   rtc_build_examples=false
   rtc_build_tools=false
   is_component_build=false
   rtc_enable_protobuf=false
   rtc_use_h264=true
   ffmpeg_branding="Chrome"
   symbol_level=0
   enable_iterator_debugging=false
   libwebrtc_desktop_capture=true
   ```

7. From `src`, run `buildtools/win/gn.exe gen out-x64-release
   --script-executable=<absolute-python.exe>` and
   `third_party/ninja/ninja.exe -C out-x64-release -j 8 libwebrtc`.
   An explicit Python avoids fetching a separate vpython environment.
8. Run `python <native>/scripts/package-sdk.py <src> <new-output-directory>`.
   It checks source revisions and patch presence, includes headers, DLL/import
   library, GN arguments, provenance, upstream notices, PATENTS, and the pinned
   upstream target-based third-party license inventory. It prints archive and
   DLL SHA256 hashes. Publish only after native acceptance passes and update the
   consumer's exact hash; the archive itself does not belong in git.

These options build FFmpeg's `libavcodec` (LGPL 2.1 or later) and OpenH264 (BSD)
into `libwebrtc.dll` for software H.264. Whoever distributes the DLL has to meet
the LGPL (licence text, source and a way to rebuild) and check the patent rules
for H.264 in their country. With `rtc_use_h264=false` the DLL has neither, and
the Windows host then needs another H.264 encoder.

The reference build used MSVC 14.44.35207, Python 3.12.7 and the Clang
toolchain pinned by WebRTC DEPS. Debugging Tools were supplied by an extracted,
Microsoft-signed `Microsoft.Debugging.Platform.DbgEng` 20260319.1511.0 NuGet
package (SHA256 `875678516f9ceed4a1c8b9b106d165106fcaa38723ad7c584c47b95b231600de`)
through a build-local SDK view; no SDK installer or application was activated.
These debugger files are build tooling and are not included in the SDK archive.

Native consumers must retain both `LIB_WEBRTC_API_DLL` and `RTC_DESKTOP_DEVICE`,
and `/MD`. Replacing only headers, or removing desktop capture/H.264 GN options,
does not preserve the required ABI and media behavior.
