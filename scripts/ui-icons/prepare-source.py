#!/usr/bin/env python3
"""Fetch/verify the pinned official Lucide SVG source used by platform generators."""
import argparse
import base64
import hashlib
import io
import json
from pathlib import Path
import re
import tarfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[2]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, help="Use a previously downloaded official npm archive")
    parser.add_argument("--output", type=Path, default=ROOT / ".artifacts/lucide-source/icons")
    args = parser.parse_args()
    source = json.loads((ROOT / "shared/lucide/source.json").read_text())
    if args.archive:
        data = args.archive.read_bytes()
    else:
        with urlopen(source["source"], timeout=45) as response:
            data = response.read()
    digest = "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()
    if digest != source["integrity"]:
        raise SystemExit("Lucide archive does not match the pinned integrity; no files written")
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        license_text = archive.extractfile("package/LICENSE").read()
        if license_text != (ROOT / "shared/lucide/LICENSE").read_bytes():
            raise SystemExit("Lucide license differs from the recorded notice; review before regeneration")
        members = [m for m in archive.getmembers() if m.isfile() and re.fullmatch(r"package/icons/[a-z0-9-]+\.svg", m.name)]
        if not members:
            raise SystemExit("No SVG assets found in the verified archive")
        args.output.mkdir(parents=True, exist_ok=True)
        for member in members:
            (args.output / Path(member.name).name).write_bytes(archive.extractfile(member).read())
    print(f"Verified {source['package']} {source['version']}: {len(members)} SVG files in {args.output}")


if __name__ == "__main__":
    main()
