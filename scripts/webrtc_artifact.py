"""Offline verification and staging for a patched Android WebRTC archive."""
import hashlib
import json
import pathlib
import shutil
import tempfile
import zipfile


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def prepare_patched(webrtc, lock, *, destination, verify_only=False, archive=None,
                    artifacts=None, vendor=None, fetch=None):
    """The caller owns downloads. Verify local and downloaded distributions identically."""
    if sum(value is not None for value in (archive, artifacts, vendor, fetch)) != 1:
        raise ValueError('Specify one patched artifact source')
    if vendor and not verify_only:
        raise ValueError('An installed dependency can only be verified')
    if vendor or artifacts:
        return _verify_and_stage(webrtc, lock, (vendor or artifacts).resolve(),
                                 vendor is not None, destination, verify_only)

    with tempfile.TemporaryDirectory(prefix='nexting-webrtc-download-') as temporary:
        downloaded = pathlib.Path(temporary)
        if fetch is not None:
            archive = downloaded / lock['asset']
            fetch(archive)
        extracted = _unpack(archive, downloaded, lock)
        return _verify_and_stage(webrtc, lock, extracted, False, destination, verify_only)


def _unpack(archive_path, downloaded, lock):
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
    return extracted


def _verify_and_stage(webrtc, lock, artifact, vendor, destination, verify_only):
    version = lock['version']
    notices = artifact / 'assets/webrtc-licenses' if vendor else artifact / 'licenses'
    manifest_path = notices / 'provenance.json' if vendor else artifact / 'provenance.json'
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
    aar = artifact / f'maven/ai/nexting/remote/webrtc/{version}/webrtc-{version}.aar' if vendor else artifact / 'nexting-webrtc.aar'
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
    if verify_only:
        print('Verified patched native AAR ' + manifest['aarSha256'])
        return

    destination = destination.resolve()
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
