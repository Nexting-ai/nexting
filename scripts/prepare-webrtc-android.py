#!/usr/bin/env python3
"""Verify a controlled native build and prepare the ignored, local Android Maven repository."""
import argparse
import hashlib
import json
import pathlib
import shutil
import tempfile
import urllib.request
import zipfile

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
version = lock['version']
sha256 = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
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

temporary_download = None
if args.download or args.archive:
    temporary_download = tempfile.TemporaryDirectory(prefix='nexting-webrtc-download-')
    downloaded = pathlib.Path(temporary_download.name)
    if args.download:
        download(args.url, downloaded / lock['asset'], lock['archiveBytes'])
    archive_path = args.archive or downloaded / lock['asset']
    if archive_path.stat().st_size != lock['archiveBytes'] or sha256(archive_path) != lock['archiveSha256']:
        raise SystemExit('Native distribution checksum mismatch')
    expected = {'nexting-webrtc.aar', 'provenance.json', 'licenses/LICENSE', 'licenses/PATENTS', 'licenses/THIRD_PARTY_LICENSES.md'}
    extracted = downloaded / 'extracted'
    with zipfile.ZipFile(archive_path) as archive:
        entries = archive.infolist()
        if len(entries) != len(expected) or {entry.filename for entry in entries} != expected:
            raise SystemExit('Unexpected native distribution entries')
        if sum(entry.file_size for entry in entries) > 128 * 1024 * 1024:
            raise SystemExit('Native distribution is too large')
        for entry in entries:
            destination = extracted / entry.filename
            destination.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(entry) as content, destination.open('wb') as output:
                shutil.copyfileobj(content, output)
    args.artifacts = extracted
artifact = (args.vendor or args.artifacts).resolve()
notices = artifact / 'assets/webrtc-licenses' if args.vendor else artifact / 'licenses'
manifest_path = notices / 'provenance.json' if args.vendor else artifact / 'provenance.json'
manifest = json.loads(manifest_path.read_text())
pins = {
    'sourceCommit': webrtc / 'webrtc.version',
    'recipeCommit': webrtc / 'webrtc-build.version',
    'depotToolsCommit': webrtc / 'android/depot-tools.version',
}
for key, path in pins.items():
    if manifest.get(key) != path.read_text().strip():
        raise SystemExit(f'Native provenance mismatch: {key}')
patches = {p.name: sha256(p) for p in sorted((webrtc / 'patches').glob('*.patch'))}
if not patches or manifest.get('patches') != patches:
    raise SystemExit('Native product patch hashes do not match the reviewed source')
aar = artifact / f'maven/ai/nexting/remote/webrtc/{version}/webrtc-{version}.aar' if args.vendor else artifact / 'nexting-webrtc.aar'
if manifest.get('aarSha256') != lock['aarSha256'] or manifest.get('aarSha256') != sha256(aar):
    raise SystemExit('Native AAR checksum mismatch')
arches = ['arm64-v8a', 'armeabi-v7a', 'x86_64']
if manifest.get('architectures') != arches:
    raise SystemExit('Native architecture manifest mismatch')
with zipfile.ZipFile(aar) as archive:
    names = set(archive.namelist())
    if 'classes.jar' not in names or any(f'jni/{arch}/libjingle_peerconnection_so.so' not in names for arch in arches):
        raise SystemExit('Native AAR is missing its Java API or required ABI')
for name in ('LICENSE', 'PATENTS', 'THIRD_PARTY_LICENSES.md'):
    if not (notices / name).is_file() or (notices / name).stat().st_size == 0:
        raise SystemExit(f'Native notice missing: {name}')
if args.verify_only:
    print('Verified patched native AAR ' + manifest['aarSha256'])
    raise SystemExit(0)

destination = args.destination.resolve()
if destination.exists():
    raise SystemExit('Refusing to overwrite an existing native dependency directory')
destination.parent.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(prefix='nexting-native-', dir=destination.parent) as temporary:
    stage = pathlib.Path(temporary) / 'vendor'
    package = stage / 'maven/ai/nexting/remote/webrtc' / version
    package.mkdir(parents=True)
    shutil.copy2(aar, package / f'webrtc-{version}.aar')
    (package / f'webrtc-{version}.pom').write_text(f'''<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>ai.nexting.remote</groupId><artifactId>webrtc</artifactId>
  <version>{version}</version><packaging>aar</packaging>
</project>
''')
    shutil.copytree(notices, stage / 'assets/webrtc-licenses')
    shutil.copy2(manifest_path, stage / 'assets/webrtc-licenses/provenance.json')
    stage.rename(destination)
print('Prepared verified native dependency ' + str(destination))
