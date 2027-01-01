"""Package the pinned, patched SDK build; no download, install, or publication."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import zipfile

WEBRTC = "b1800a61db8320af5c14456c13622d8b85b1ed39"
WRAPPER = "557808919a58fb93b0569d7e0d149312db637a91"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Pinned WebRTC src with patched libwebrtc subdirectory")
    parser.add_argument("output", type=Path, help="New, empty packaging directory")
    args = parser.parse_args()
    source, output = args.source.resolve(), args.output.resolve()
    revision = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip()
    if revision != WEBRTC:
        raise RuntimeError("Unexpected WebRTC revision")
    wrapper_revision = subprocess.check_output(["git", "-C", str(source / "libwebrtc"), "rev-parse", "HEAD"], text=True).strip()
    if wrapper_revision != WRAPPER:
        raise RuntimeError("Unexpected wrapper revision")
    patch = Path(__file__).resolve().parent.parent / "third-party/libwebrtc-no-audio-devices.patch"
    subprocess.run(["git", "apply", "--reverse", "--check", str(patch)], cwd=source / "libwebrtc", check=True)
    output.mkdir(parents=True, exist_ok=False)
    sdk = output / "libwebrtc-x64-release"
    (sdk / "lib").mkdir(parents=True)
    build = source / "out-x64-release"
    for name in ["libwebrtc.dll", "libwebrtc.dll.lib"]:
        shutil.copy2(build / name, sdk / "lib" / name)
    shutil.copytree(source / "libwebrtc/include", sdk / "include")
    for name in ["LICENSE", "NOTICE"]:
        shutil.copy2(source / "libwebrtc" / name, sdk / name)
    shutil.copy2(source / "PATENTS", sdk / "WebRTC.PATENTS")

    # Use the pinned upstream inventory. Invoke GN directly with this Python so
    # generating notices does not bootstrap an unrelated vpython environment.
    spec = importlib.util.spec_from_file_location("webrtc_licenses", source / "tools_webrtc/libs/generate_licenses.py")
    licenses = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(licenses)

    def gn_description(build_dir, target):
        return subprocess.check_output([
            str(source / "buildtools/win/gn.exe"), "desc", "--all", "--format=json",
            "--script-executable=" + sys.executable, str(build_dir), target,
        ], cwd=source, text=True)

    licenses.LicenseBuilder._run_gn = staticmethod(gn_description)
    licenses.LicenseBuilder([str(build)], ["//libwebrtc:libwebrtc"]).generate_license_text(str(sdk))
    shutil.copy2(build / "args.gn", sdk / "args.gn")
    provenance = {
        "wrapperRevision": WRAPPER,
        "webrtcRevision": WEBRTC,
        "patchSha256": hashlib.sha256(patch.read_bytes()).hexdigest(),
        "dllSha256": hashlib.sha256((sdk / "lib/libwebrtc.dll").read_bytes()).hexdigest(),
        "factory": "CreateRTCPeerConnectionFactoryWithoutAudioDevices",
    }
    (sdk / "nexting-provenance.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    archive = output / "libwebrtc-win-x64-no-audio-devices.zip"
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
        for path in sorted(sdk.rglob("*")):
            if path.is_file():
                bundle.write(path, path.relative_to(output).as_posix())
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    archive.with_suffix(".zip.sha256").write_text(f"{digest}  {archive.name}\n", encoding="ascii")
    print(json.dumps({"archive": str(archive), "bytes": archive.stat().st_size, "sha256": digest, **provenance}, indent=2))


if __name__ == "__main__":
    main()
