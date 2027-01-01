#!/usr/bin/env python3
"""The worker must die with its owner while a different process still holds stdin."""

import json
import os
import select
import signal
import subprocess
import sys
from pathlib import Path

read_stdin, write_stdin = os.pipe()
read_stdout, write_stdout = os.pipe()
read_owner, write_owner = os.pipe()
read_pid, write_pid = os.pipe()

owner = os.fork()
if owner == 0:
    os.close(write_owner)
    exe = Path(sys.argv[1]).resolve()
    peer = subprocess.Popen([exe, "--serve"], stdin=read_stdin, stdout=write_stdout)
    os.write(write_pid, str(peer.pid).encode())
    os.close(write_pid)
    os.read(read_owner, 1)
    os._exit(0)

for fd in (read_stdin, write_stdout, read_owner, write_pid):
    os.close(fd)

pid = int(os.read(read_pid, 32))
os.close(read_pid)
pidfd = os.pidfd_open(pid)
owner_alive = True
try:
    create = {
        "version": 1, "type": "peer.create", "requestId": "ready", "accountId": "fixture",
        "sessionId": "12345678-0000-4000-8000-0123456789ab", "generation": "owner-test",
        "role": "host", "purpose": "files", "iceServers": [],
    }
    os.write(write_stdin, json.dumps(create).encode() + b"\n")
    assert select.select([read_stdout], [], [], 10)[0], "worker did not initialize"
    output = os.fdopen(read_stdout)
    assert json.loads(output.readline())["type"] == "peer.created"
    os.close(write_owner)
    assert os.waitpid(owner, 0)[1] == 0
    owner_alive = False
    # This process still owns the open stdin writer. It cannot signal EOF.
    assert select.select([pidfd], [], [], 3)[0], "worker survived without its owner"
    print("Linux native worker exited after owner death with stdin still open")
finally:
    if owner_alive:
        os.close(write_owner)
        os.waitpid(owner, 0)
    if not select.select([pidfd], [], [], 0)[0]:
        signal.pidfd_send_signal(pidfd, signal.SIGTERM)
    os.close(pidfd)
    os.close(write_stdin)
