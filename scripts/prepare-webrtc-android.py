#!/usr/bin/env python3
"""Verify a controlled native build and prepare the ignored, local Android Maven repository."""
import argparse
import json
import pathlib
import shutil
import tempfile
import urllib.request
import zipfile

from webrtc_artifact import prepare_patched, sha256

root = pathlib.Path(__file__).resolve().parent.parent
# The remote-control package and the Android app sit in different folders in each repository.
webrtc, android = next((w, a) for w, a in (
    (root / 'remote/WebRTC', root / 'android'),
    (root / 'packages/remote-protocol/WebRTC', root / 'apps/nexting/android'),
) if w.is_dir())
parser = argparse.ArgumentParser()
source = parser.add_mutually_exclusive_group(required=True)
source.add_argument('--artifacts', type=pathlib.Path)
source.add_argument('--vendor', type=pathlib.Path, help='Reverify a prepared repository; requires --verify-only')
source.add_argument('--archive', type=pathlib.Path, help='Prepare the reviewed, checksum-pinned distribution archive')
source.add_argument('--download', action='store_true', help='Download the pinned public Android AAR from Maven Central')
source.add_argument('--upstream-file', type=pathlib.Path, help='Offline copy of the Maven Central AAR')
source.add_argument('--verify-upstream', type=pathlib.Path, help='Verify an installed public Android dependency')
parser.add_argument('--url', help='With --download, explicitly use the pinned custom archive from a mirror instead')
parser.add_argument('--destination', type=pathlib.Path, default=android / 'remote-webrtc/vendor')
parser.add_argument('--verify-only', action='store_true')
args = parser.parse_args()
lock = json.loads((webrtc / 'android/artifact.json').read_text())
if args.vendor and not args.verify_only:
    parser.error('--vendor only supports --verify-only')
if args.url and not args.download:
    parser.error('--url only supports --download')


def download(url, target, size):
    try:
        with urllib.request.urlopen(url, timeout=180) as response, target.open('xb') as output:
            remaining = size + 1
            while remaining and (block := response.read(min(1 << 20, remaining))):
                output.write(block)
                remaining -= len(block)
    except OSError:
        raise SystemExit('Download failed. Provide a verified file with --upstream-file or --archive.') from None


def prepare_upstream():
    pin = lock['upstream']
    filename = f"android-{pin['version']}.aar"
    url = f"https://repo.maven.apache.org/maven2/io/github/webrtc-sdk/android/{pin['version']}/{filename}"
    destination = args.destination.resolve()
    with tempfile.TemporaryDirectory(prefix='nexting-android-') as scratch:
        # Verify an immutable copy. The source may be replaced during staging.
        aar = pathlib.Path(scratch) / filename
        if args.download:
            download(url, aar, pin['aarBytes'])
        else:
            source = args.upstream_file or args.verify_upstream / filename
            if not source.is_file() or source.is_symlink() or source.stat().st_size != pin['aarBytes']:
                raise SystemExit('Missing public Android SDK or invalid size')
            shutil.copyfile(source, aar)
        if aar.stat().st_size != pin['aarBytes'] or sha256(aar) != pin['aarSha256']:
            raise SystemExit('Public Android SDK checksum mismatch')
        with zipfile.ZipFile(aar) as archive:
            names = set(archive.namelist())
            if 'classes.jar' not in names or any(f'jni/{arch}/libjingle_peerconnection_so.so' not in names
                                                 for arch in ('arm64-v8a', 'armeabi-v7a', 'x86_64')):
                raise SystemExit('Public Android SDK missing classes or required ABI')
        if not args.verify_upstream and not args.verify_only:
            destination.parent.mkdir(parents=True, exist_ok=True)
            if destination.exists():
                raise SystemExit('Refusing to overwrite an existing native dependency directory')
            with tempfile.TemporaryDirectory(prefix='nexting-android-stage-', dir=destination.parent) as directory:
                stage = pathlib.Path(directory) / 'vendor'
                stage.mkdir()
                shutil.copyfile(aar, stage / filename)
                (stage / 'provenance.json').write_text(json.dumps(dict(url=url, **pin), indent=2) + '\n')
                stage.rename(destination)
        print(f"Verified upstream {filename} {pin['aarSha256']}")


if args.verify_upstream or args.upstream_file or (args.download and not args.url):
    prepare_upstream()
    raise SystemExit(0)

prepare_patched(
    webrtc, lock, destination=args.destination, verify_only=args.verify_only,
    vendor=args.vendor, artifacts=args.artifacts, archive=args.archive,
    fetch=(lambda target: download(args.url, target, lock['archiveBytes'])) if args.download else None,
)
