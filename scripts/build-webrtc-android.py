#!/usr/bin/env python3
"""Produce a patched AAR from the same source/recipe pins as the iOS app."""
import argparse
import pathlib
import os
import shutil
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument('--recipe', required=True, type=pathlib.Path)
parser.add_argument('--output', required=True, type=pathlib.Path)
parser.add_argument('--docker-context', required=True)
parser.add_argument('--verify-only', action='store_true')
parser.add_argument('--build-proxy', help='Optional build-container HTTP proxy; never persisted in the image')
args = parser.parse_args()
root = pathlib.Path(__file__).resolve().parent.parent
# The remote-control package sits in a different folder in each repository.
webrtc = next(p for p in (root / 'remote/WebRTC', root / 'packages/remote-protocol/WebRTC') if p.is_dir())
if not args.recipe.is_absolute() or not args.output.is_absolute():
    parser.error('recipe and output must be absolute paths')
source_pin = (webrtc / 'webrtc.version').read_text().strip()
recipe_pin = (webrtc / 'webrtc-build.version').read_text().strip()
actual = subprocess.check_output(['git', '-C', str(args.recipe), 'rev-parse', 'HEAD'], text=True).strip()
dirty = subprocess.check_output(['git', '-C', str(args.recipe), 'status', '--porcelain', '--untracked-files=no'], text=True)
if actual != recipe_pin or dirty:
    raise SystemExit('A clean checkout of the pinned WebRTC recipe is required')
version = dict(line.split('=', 1) for line in (args.recipe / 'build/VERSION').read_text().splitlines() if '=' in line)
if version.get('WEBRTC_COMMIT') != source_pin:
    raise SystemExit('The pinned recipe does not map to the pinned source')
if args.verify_only:
    print(f'Verified recipe {recipe_pin} and source {source_pin}')
    raise SystemExit(0)
if args.output.exists():
    raise SystemExit('Refusing to overwrite an existing artifact directory')

with tempfile.TemporaryDirectory(prefix='nexting-webrtc-android-') as staging:
    context = pathlib.Path(staging)
    shutil.copytree(args.recipe / 'build', context / 'recipe', ignore=shutil.ignore_patterns('_source', '_build', '_package'))
    shutil.copytree(webrtc, context / 'product/remote/WebRTC')
    scripts = context / 'product/scripts'
    scripts.mkdir(parents=True)
    shutil.copy2(root / 'scripts/apply-webrtc-patches.py', scripts)
    standalone = shutil.which('docker-buildx')
    command = [standalone] if standalone else ['docker', '--context', args.docker_context, 'buildx']
    environment = os.environ.copy()
    environment['DOCKER_CONTEXT'] = args.docker_context
    build_arguments = []
    if args.build_proxy:
        build_arguments = ['--build-arg', f'HTTP_PROXY={args.build_proxy}',
                           '--build-arg', f'HTTPS_PROXY={args.build_proxy}']
    subprocess.run(command + ['build',
        '--platform', 'linux/amd64', '--progress', 'plain',
        '--file', str(webrtc / 'android/Dockerfile'),
        '--target', 'artifact', '--output', f'type=local,dest={args.output}',
        *build_arguments, str(context),
    ], check=True, env=environment)
