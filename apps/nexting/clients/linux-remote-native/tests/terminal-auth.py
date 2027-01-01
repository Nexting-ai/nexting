#!/usr/bin/env python3
"""Exercise native child ownership and observation fencing using synthetic helpers."""

import os
from pathlib import Path
import shlex
import subprocess
import tempfile


OBSERVER = """#!/usr/bin/python3
import json
import os
import select
import time
from pathlib import Path

revision = 0
current = "unlocked"
marker = Path(os.environ["NEXTING_FIXTURE_MARKER"])
while True:
    revision += 1
    lock = "locked" if marker.exists() else "unlocked"
    print(json.dumps({"type": "osObservation", "osOwner": f"uid:{os.getuid()}",
        "osSession": "fixture-42", "available": True,
        "lock": lock, "transition": lock != current or revision == 1,
        "revision": str(revision), "observedMonotonicNs": str(time.monotonic_ns())}), flush=True)
    current = lock
    if select.select([0], [], [], .03)[0]:
        break
"""

VERIFIER = """#!/usr/bin/python3
import os
import socket
import struct
import sys
import time
from pathlib import Path

assert sys.argv[1] == "--parent-pid"
with socket.socket(fileno=os.dup(0)) as connection:
    raw = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    assert struct.unpack("3i", raw) == (int(sys.argv[2]), os.getuid(), os.getgid())
    assert int(sys.argv[2]) == os.getppid()
    with connection.makefile("rb") as data:
        assert data.read(513) == b"NEXTING-FIXTURE-ONLY"
if os.environ.get("NEXTING_FIXTURE_LOCK_TRANSITION") == "1":
    Path(os.environ["NEXTING_FIXTURE_MARKER"]).touch()
time.sleep(.08)
"""


def executable(path, source):
    path.write_text(source)
    path.chmod(0o700)


def run():
    source = Path(__file__).resolve().parents[1]
    build = source / "build"
    build.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="terminal-auth-fixture-", dir=build) as partial:
        runtime = Path(partial)
        (runtime / "binaries").mkdir()
        helpers = runtime / "terminal-host/native/linux/bin"
        helpers.mkdir(parents=True)
        executable(helpers / "terminal-observer", OBSERVER)
        executable(helpers / "terminal-password", VERIFIER)
        target = runtime / "binaries" / "fixture"
        flags = shlex.split(subprocess.check_output(["pkg-config", "--cflags", "--libs", "gio-2.0"], text=True))
        subprocess.run(
            ["c++", "-std=c++17", "-Wall", "-Wextra", "-Werror", "tests/terminal-auth-fixture.cpp",
             "src/terminal_auth.cpp", *flags, "-o", target], cwd=source, check=True,
        )
        environment = {**os.environ, "NEXTING_FIXTURE_MARKER": str(runtime / "transition")}
        for transitioned, expected in [(False, "success"), (True, "invalid")]:
            environment["NEXTING_FIXTURE_LOCK_TRANSITION"] = str(int(transitioned))
            result = subprocess.run([target, expected], env=environment, check=True,
                                    capture_output=True, text=True, timeout=8)
            assert result.stdout == expected + "\n" and not result.stderr
    print("Terminal native auth fixture: socket ownership verified and lock transition fenced")


if __name__ == "__main__":
    run()
