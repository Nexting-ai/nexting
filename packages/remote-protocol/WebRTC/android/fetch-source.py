"""Fetch exact Android inputs without downloading unrelated Git history.

The reviewed recipe still owns DEPS, patches, version generation and GN settings.
Only checkout transport differs: pinned shallow checkouts and resumable build cache.
"""
import os
import pathlib
import subprocess
import sys

recipe = pathlib.Path('/recipe')
product = pathlib.Path('/product')
workspace = recipe / '_source/android'
workspace.mkdir(parents=True, exist_ok=True)
sys.path.insert(0, str(recipe))
import run as upstream

# Apply the checkout transport policy to gclient's child Git processes too.
# Some HTTP proxies truncate Google's large HTTP/2 pack responses. This only
# selects HTTP framing; certificate checks and every pinned revision stay intact.
git_config_count = int(os.environ.get('GIT_CONFIG_COUNT', '0'))
os.environ[f'GIT_CONFIG_KEY_{git_config_count}'] = 'http.version'
os.environ[f'GIT_CONFIG_VALUE_{git_config_count}'] = 'HTTP/1.1'
os.environ['GIT_CONFIG_COUNT'] = str(git_config_count + 1)


def checkout(url, destination, revision):
    destination.mkdir(parents=True, exist_ok=True)
    if not (destination / '.git').exists():
        subprocess.run(['git', 'init', str(destination)], check=True)
        subprocess.run(['git', '-C', str(destination), 'remote', 'add', 'origin', url], check=True)
    current = subprocess.run(['git', '-C', str(destination), 'rev-parse', 'HEAD'], capture_output=True, text=True)
    if current.returncode != 0 or current.stdout.strip() != revision:
        subprocess.run(['git', '-C', str(destination), '-c', 'http.version=HTTP/1.1',
                        'fetch', '--depth=1', 'origin', revision], check=True)
        subprocess.run(['git', '-C', str(destination), 'checkout', '--detach', revision], check=True)


depot_pin = (product / 'remote/WebRTC/android/depot-tools.version').read_text().strip()
source_pin = (product / 'remote/WebRTC/webrtc.version').read_text().strip()
depot = workspace / 'depot_tools'
checkout('https://chromium.googlesource.com/chromium/tools/depot_tools.git', depot, depot_pin)
os.environ['PATH'] = str(depot) + os.pathsep + os.environ['PATH']
# gclient/vpython now bootstrap via uv, while this pinned GN launcher still
# requires depot_tools' hermetic CPython path. Initialize that pinned manifest
# explicitly; do not bypass its interpreter or package verification.
subprocess.run(['bash', '-e', '-c', 'source "$1/bootstrap_python3"; bootstrap_python3',
                'nexting-python-bootstrap', str(depot)], check=True)
webrtc = workspace / 'webrtc'
source = webrtc / 'src'
checkout('https://github.com/webrtc-sdk/webrtc.git', source, source_pin)
subprocess.run(['git', '-C', str(source), 'reset', '--hard', source_pin], check=True)
# A cached checkout keeps the untracked files that product patches create, so
# re-applying them after the reset would fail. Remove exactly those files.
for patch in sorted((product / 'remote/WebRTC/patches').glob('*.patch')):
    lines = patch.read_text().splitlines()
    for header, mode in zip(lines, lines[1:]):
        if header.startswith('diff --git ') and mode.startswith('new file mode'):
            (source / header.split(' b/', 1)[1]).unlink(missing_ok=True)
(webrtc / '.gclient').write_text((recipe / '.gclient').read_text() + "\ntarget_os = ['android']\n")
subprocess.run(['gclient', 'sync', '-D', '--force', '--reset', '--no-history', '--jobs=2'], cwd=webrtc, check=True)

for name in upstream.PATCHES['android']:
    depth, parts = upstream.PATCH_INFO.get(name, (1, ['.']))
    upstream.apply_patch(str(recipe / 'patches' / name), str(source.joinpath(*parts)), depth)

version = upstream.read_version_file('VERSION')
upstream.build_webrtc_android(
    source_dir=str(workspace), build_dir=str(recipe / '_build/android/release'),
    version_info=upstream.VersionInfo(version['WEBRTC_VERSION'], version['WEBRTC_COMMIT'], version['WEBRTC_BUILD_VERSION']),
    extra_gn_args='', nobuild=True, nobuild_aar=True,
)
