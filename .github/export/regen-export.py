#!/usr/bin/env python3
"""Regenerate .github/export/EXPORT.json: every exported file path with its SHA-256.

The receipt lists the repository's files (tracked plus untracked, not ignored),
sorted case-insensitively; the receipt itself is never listed. It proves which
bytes were exported, not that they may be published: review the content first.

  python3 .github/export/regen-export.py                    # rewrite receipt from the working tree
  python3 .github/export/regen-export.py --check            # exit 1 when receipt is stale
  python3 .github/export/regen-export.py --gate             # also run .github/export/export-gate.mjs
  python3 .github/export/regen-export.py --rev HEAD         # print the receipt of a commit
  python3 .github/export/regen-export.py --release NAME     # label the receipt (default: public-source)
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys

DEFAULT_RELEASE = "public-source"
RECEIPT_PATH = ".github/export/EXPORT.json"
# Parts of the repository with their own checks; keep in step with OUT_OF_SCOPE_RE in export-gate.mjs.
OUT_OF_SCOPE = ("devices/", "hardware-opensource/", "plugin/", ".github/assets/", ".github/workflows/nexting-devices-")


def git(root, *args, binary=False):
    result = subprocess.run(["git", "-C", root, *args], capture_output=True, check=True)
    return result.stdout if binary else result.stdout.decode("utf-8")


def receipt(root, rev, release):
    if rev:
        names = git(root, "ls-tree", "-r", "--name-only", "-z", rev).split("\0")
        content = lambda path: git(root, "show", f"{rev}:./{path}", binary=True)
    else:
        names = git(root, "ls-files", "--cached", "--others", "--exclude-standard", "-z").split("\0")
        names = [name for name in names if os.path.isfile(os.path.join(root, name))]

        def content(path):
            with open(os.path.join(root, path), "rb") as handle:
                return handle.read()

    targets = sorted({name for name in names if name and name != RECEIPT_PATH and not name.startswith(OUT_OF_SCOPE)}, key=str.lower)
    files = [{"target": path, "sha256": hashlib.sha256(content(path)).hexdigest()} for path in targets]
    return json.dumps({"schemaVersion": 1, "release": release, "files": files}, indent=2, ensure_ascii=False) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", default=os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
    parser.add_argument("--rev", help="hash a commit instead of the working tree and print the receipt")
    parser.add_argument("--release", default=DEFAULT_RELEASE, help=f"release label (default: {DEFAULT_RELEASE})")
    parser.add_argument("--check", action="store_true", help=f"compare with {RECEIPT_PATH} instead of writing it")
    parser.add_argument("--gate", action="store_true", help="run .github/export/export-gate.mjs after checking or writing the receipt")
    args = parser.parse_args()
    out = receipt(args.root, args.rev, args.release)
    path = os.path.join(args.root, RECEIPT_PATH)
    if args.check:
        with open(path, encoding="utf-8") as handle:
            current = handle.read()
        if current != out:
            print(f"{RECEIPT_PATH} is stale: run python3 .github/export/regen-export.py", file=sys.stderr)
            return 1
    elif args.rev:
        sys.stdout.write(out)
    else:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(out)
    if args.gate:
        gate_script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "export-gate.mjs")
        gate = subprocess.run(["node", gate_script, "--root", args.root])
        return gate.returncode
    return 0


if __name__ == "__main__":
    sys.exit(main())
