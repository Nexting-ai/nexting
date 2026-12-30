import os
from pathlib import Path
import socket
import subprocess
import sys
import unittest


VERIFIER = Path(__file__).resolve().parents[1] / "native/linux/bin/terminal-password"


def invoke(child_socket, parent_socket, payload, parent_pid=None):
    pid = os.getpid() if parent_pid is None else parent_pid
    if parent_socket is not None:
        parent_socket.sendall(payload)
        parent_socket.shutdown(socket.SHUT_WR)
    result = subprocess.run(
        [VERIFIER, "--parent-pid", str(pid)],
        stdin=child_socket,
        capture_output=True,
        timeout=10,
        check=False,
    )
    if result.stdout or result.stderr:
        raise AssertionError("password verifier unexpectedly emitted output")
    return result.returncode


@unittest.skipUnless(sys.platform == "linux" and os.getuid() != 0, "requires unprivileged Linux")
class PasswordVerifierTests(unittest.TestCase):
    def test_owned_socket_reaches_payload_validation_without_using_an_account(self):
        cases = (b"", b"a\0b", b"a" * 513)
        for payload in cases:
            child, parent = socket.socketpair()
            with self.subTest(length=len(payload)), child, parent:
                self.assertEqual(invoke(child, parent, payload), 1)

    def test_rejects_an_incorrect_parent_and_non_socket_input(self):
        child, parent = socket.socketpair()
        with child, parent:
            self.assertEqual(invoke(child, parent, b"", parent_pid=os.getpid() + 1), 2)
        self.assertEqual(invoke(subprocess.DEVNULL, None, b""), 2)

    def test_rejects_socket_created_by_a_different_process(self):
        child, parent = socket.socketpair()
        with child, parent:
            pid = os.fork()
            if pid == 0:
                try:
                    os._exit(0 if invoke(child, parent, b"") == 2 else 1)
                except Exception:
                    os._exit(1)
            _, status = os.waitpid(pid, 0)
            self.assertEqual(os.waitstatus_to_exitcode(status), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
