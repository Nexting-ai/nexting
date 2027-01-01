#!/usr/bin/env python3
"""Apply reviewed product patches to the pinned, Apple-prefixed SDK source."""
import pathlib
import subprocess
import sys

root = pathlib.Path(__file__).resolve().parent.parent
# The remote-control package sits in a different folder in each repository.
webrtc = next(p for p in (root / "remote/WebRTC", root / "packages/remote-protocol/WebRTC") if p.is_dir())
if len(sys.argv) != 2:
    sys.exit("Usage: apply-webrtc-patches.py PINNED_WEBRTC_SOURCE")
source = pathlib.Path(sys.argv[1]).resolve()
expected = (webrtc / "webrtc.version").read_text().strip()
actual = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip()
if actual != expected:
    sys.exit("WebRTC source revision does not match the reviewed pin")
patches = sorted((webrtc / "patches").glob("*.patch"))
if not patches:
    sys.exit("No reviewed WebRTC product patches found")
for patch in patches:
    command = ["git", "-C", str(source), "apply"]
    if subprocess.run(command + ["--reverse", "--check", str(patch)], capture_output=True).returncode == 0:
        continue
    subprocess.run(command + ["--check", str(patch)], check=True)
    subprocess.run(command + [str(patch)], check=True)
    print("Applied " + patch.name)
