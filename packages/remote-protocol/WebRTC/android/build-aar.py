"""Build the pinned Android receiver with Nexting's reviewed product patch."""
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys

recipe = pathlib.Path('/recipe')
source = recipe / '_source/android/webrtc/src'
product = pathlib.Path('/product')
output = pathlib.Path('/artifacts')
output.mkdir()
sys.path.insert(0, str(recipe))
import run as upstream

source_pin = (product / 'remote/WebRTC/webrtc.version').read_text().strip()
recipe_pin = (product / 'remote/WebRTC/webrtc-build.version').read_text().strip()
actual = subprocess.check_output(['git', '-C', str(source), 'rev-parse', 'HEAD'], text=True).strip()
if actual != source_pin:
    raise SystemExit('WebRTC source does not match the reviewed pin')

# Keep the reviewed recipe's codec configuration. Android's H.264 receiver uses
# MediaCodec; rtc_use_h264 enables the separate native OpenH264 software path.
jobs = int(os.environ.get('NEXTING_NATIVE_JOBS', '6'))
if not 1 <= jobs <= 32:
    raise SystemExit('NEXTING_NATIVE_JOBS must be between 1 and 32')
gn = list(upstream.COMMON_GN_ARGS)
gn += ['is_debug=false', 'is_java_debug=false', 'treat_warnings_as_errors=false']
subprocess.run([
    'python3', str(source / 'tools_webrtc/android/build_aar.py'),
    '--build-dir', str(source / 'out/nexting-aar'),
    '--output', str(output / 'nexting-webrtc.aar'),
    '--arch', 'arm64-v8a', 'armeabi-v7a', 'x86_64',
    # This pinned build_aar uses Siso, whose local concurrency flag differs
    # from Ninja's. Remote execution remains disabled by the upstream default.
    f'--extra-ninja-switches=-local_jobs={jobs}',
    '--extra-gn-args', *gn,
], cwd=source, check=True)

licenses = output / 'licenses'
licenses.mkdir()
for name in ('LICENSE', 'PATENTS'):
    shutil.copy2(source / name, licenses / name)
shutil.move(output / 'LICENSE.md', licenses / 'THIRD_PARTY_LICENSES.md')

patches = {
    path.name: hashlib.sha256(path.read_bytes()).hexdigest()
    for path in sorted((product / 'remote/WebRTC/patches').glob('*.patch'))
}
(output / 'provenance.json').write_text(json.dumps({
    'sourceCommit': source_pin,
    'recipeCommit': recipe_pin,
    'depotToolsCommit': (product / 'remote/WebRTC/android/depot-tools.version').read_text().strip(),
    'patches': patches,
    'gnArgs': gn,
    'architectures': ['arm64-v8a', 'armeabi-v7a', 'x86_64'],
    'aarSha256': hashlib.sha256((output / 'nexting-webrtc.aar').read_bytes()).hexdigest(),
}, indent=2) + '\n')
