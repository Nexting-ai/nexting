#!/usr/bin/env python3
"""Run native answer-pool and relay-media regressions on disposable local coturn.
No device installation, screen capture, Cloud request or production listener.
"""
import argparse
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import time


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--framework', type=Path)
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    turnserver = shutil.which('turnserver')
    if not turnserver:
        raise RuntimeError('coturn is required')
    if args.framework and not args.framework.is_dir():
        raise RuntimeError('framework does not exist')
    # Reserve a port on both transports. The child must stay alive and log the
    # test's unique credential; an unrelated service is never a passing probe.
    with socket.socket() as tcp, socket.socket(type=socket.SOCK_DGRAM) as udp:
        tcp.bind(('127.0.0.1', 0))
        port = tcp.getsockname()[1]
        udp.bind(('127.0.0.1', port))
    secret = secrets.token_urlsafe(32)
    env = os.environ.copy()
    env.update(NEXTING_ANSWER_PROBE=str(output), NEXTING_TURN_PREWARM_LOG=str(output/'turn.log'),
               NEXTING_TURN_PREWARM_PORT=str(port), NEXTING_TURN_PREWARM_SECRET=secret)
    if args.framework:
        env['NEXTING_DIAGNOSTIC_WEBRTC_FRAMEWORK'] = str(args.framework.resolve())
    root = Path(__file__).resolve().parents[2]
    # The remote-control package sits in a different folder in each repository.
    package = next(p for p in (root/'remote', root/'packages/remote-protocol') if (p/'Package.swift').is_file())
    with (output/'turn.log').open('w') as log:
        child = subprocess.Popen([turnserver, '-n', '--listening-ip=127.0.0.1', '--relay-ip=127.0.0.1',
            '--listening-port='+str(port), '--realm=nexting-isolated-answer', '--use-auth-secret',
            '--static-auth-secret='+secret, '--allow-loopback-peers', '--no-tls', '--relay-threads=1',
            '--log-file=stdout', '--simple-log', '--verbose', '--pidfile='+str(output/'turn.pid')],
            stdout=log, stderr=subprocess.STDOUT)
        try:
            time.sleep(.3)
            if child.poll() is not None:
                raise RuntimeError('isolated coturn did not start; see turn.log')
            with (output/'test.log').open('w') as test_log:
                result = subprocess.run(['swift', 'test', '--filter',
                    'nativeAnswerConsumesPrewarmedTurnAllocation|nativeTurnPoolSurvivesLaterExpiryBeforeOffer'],
                    cwd=package, env=env, stdout=test_log, stderr=subprocess.STDOUT, timeout=600)
            if child.poll() is not None:
                raise RuntimeError('isolated coturn exited during the probe')
        finally:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
    for file in output.rglob('*'):
        if file.is_file():
            file.chmod(0o600)
    print('Probe exit:', result.returncode, 'Evidence:', output)
    return result.returncode


if __name__ == '__main__':
    raise SystemExit(main())
