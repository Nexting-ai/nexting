#!/usr/bin/env python3
"""Verify a rebuilt SDK and the actual app payload, tolerating code signing only.

The manifest is trusted build provenance, not an assertion extracted from the
binary. Retain the real answer-pool probe receipt alongside this identity proof.
No app installation, launch, device access or service activation occurs here.
"""
import argparse
import hashlib
import json
from pathlib import Path
import plistlib
import struct
import sys


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def verify_sdk(root, sdk, manifest_path):
    manifest = json.loads(manifest_path.read_text())
    # The remote-control package sits in a different folder in each repository.
    pins = next(p for p in (root / "remote/WebRTC", root / "packages/remote-protocol/WebRTC") if p.is_dir())
    for key, name in [("source", "webrtc.version"), ("recipe", "webrtc-build.version")]:
        if manifest.get(key) != (pins / name).read_text().strip():
            raise ValueError(f"SDK {key} does not match repository pin")
    patches = {p.name: sha256(p) for p in sorted((pins / "patches").glob("*.patch"))}
    if not patches or manifest.get("productPatches") != patches:
        raise ValueError("SDK manifest is missing the current product patch hashes")
    files = manifest.get("files", {})
    actual = {str(p.relative_to(sdk)) for p in sdk.rglob("*") if p.is_file()}
    if not files or set(files) != actual:
        raise ValueError("SDK file inventory does not match manifest")
    for name, expected in files.items():
        path = sdk / name
        try:
            path.resolve().relative_to(sdk.resolve())
        except ValueError as error:
            raise ValueError("SDK file escapes framework directory") from error
        if sha256(path) != expected:
            raise ValueError(f"SDK file hash mismatch: {name}")
    return manifest


def macho_identity(data):
    """Compare executable UUID/architecture and every file-backed section.

    __LINKEDIT/code signatures legitimately change on embed. UUID alone is not
    enough: also compare code and data, and reject unsupported/truncated inputs.
    """
    try:
        magic, cpu, subtype, _, count, command_bytes, _, _ = struct.unpack_from("<8I", data)
        if magic != 0xFEEDFACF or count == 0 or count > command_bytes // 8:
            raise ValueError("Expected a thin 64-bit Mach-O framework")
        end = 32 + command_bytes
        if end > len(data):
            raise ValueError("Truncated Mach-O load commands")
        at, uuid, sections = 32, None, {}
        for _ in range(count):
            command, length = struct.unpack_from("<II", data, at)
            if length < 8 or at + length > end:
                raise ValueError("Invalid Mach-O load command")
            if command == 0x1B:
                if length != 24 or uuid is not None:
                    raise ValueError("Invalid Mach-O UUID")
                uuid = data[at + 8:at + 24].hex()
            if command == 0x19:
                if length < 72:
                    raise ValueError("Truncated segment")
                nsects = struct.unpack_from("<I", data, at + 64)[0]
                if 72 + nsects * 80 > length:
                    raise ValueError("Truncated section table")
                for index in range(nsects):
                    pos = at + 72 + index * 80
                    name = data[pos:pos + 16].split(b"\0")[0].decode("ascii")
                    segment = data[pos + 16:pos + 32].split(b"\0")[0].decode("ascii")
                    size, offset = struct.unpack_from("<QI", data, pos + 40)
                    kind = struct.unpack_from("<I", data, pos + 64)[0] & 0xFF
                    if kind not in (1, 12, 18) and size:
                        if offset < end or offset + size > len(data):
                            raise ValueError("Invalid file-backed section")
                        key = segment + "," + name
                        if key in sections:
                            raise ValueError("Duplicate Mach-O section")
                        sections[key] = hashlib.sha256(data[offset:offset + size]).hexdigest()
            at += length
        if at != end or uuid is None or "__TEXT,__text" not in sections:
            raise ValueError("Missing Mach-O identity")
        return {"cpu": cpu, "subtype": subtype, "uuid": uuid, "sections": sections}
    except (struct.error, UnicodeDecodeError) as error:
        raise ValueError("Malformed Mach-O framework") from error


def binary_identities(data):
    """Allow Xcode to thin a verified universal SDK for the target device."""
    if len(data) < 8:
        raise ValueError("Truncated framework")
    magic, count = struct.unpack_from(">II", data)
    if magic not in (0xCAFEBABE, 0xCAFEBABF):
        identity = macho_identity(data)
        return {(identity["cpu"], identity["subtype"]): identity}
    wide = magic == 0xCAFEBABF
    entry_size = 32 if wide else 20
    table_end = 8 + count * entry_size
    if not 1 <= count <= 32 or table_end > len(data):
        raise ValueError("Invalid universal framework table")
    identities = {}
    for index in range(count):
        values = struct.unpack_from(">IIQQII" if wide else ">IIIII", data, 8 + index * entry_size)
        cpu, subtype, offset, size = values[:4]
        if offset < table_end or offset + size > len(data):
            raise ValueError("Truncated universal framework slice")
        identity = macho_identity(data[offset:offset + size])
        key = (cpu, subtype)
        if key != (identity["cpu"], identity["subtype"]) or key in identities:
            raise ValueError("Invalid universal framework architecture")
        identities[key] = identity
    return identities


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--framework", required=True, type=Path)
    parser.add_argument("--manifest", required=True, type=Path)
    parser.add_argument("--app", type=Path)
    parser.add_argument("--platform", choices=["ios", "macos"])
    args = parser.parse_args()
    if bool(args.app) != bool(args.platform):
        parser.error("--app and --platform must be supplied together")
    root = Path(__file__).resolve().parents[2]
    manifest = verify_sdk(root, args.framework, args.manifest)
    receipt = {"source": manifest["source"], "recipe": manifest["recipe"],
               "productPatches": manifest["productPatches"], "manifestSha256": sha256(args.manifest),
               "framework": str(args.framework.resolve()), "verifiedSDKFiles": len(manifest["files"])}
    if args.app:
        info = plistlib.loads((args.framework / "Info.plist").read_bytes())
        slices = [item for item in info["AvailableLibraries"]
                  if item["SupportedPlatform"] == args.platform
                  and not item.get("SupportedPlatformVariant")]
        if len(slices) != 1:
            raise ValueError("Expected exactly one native SDK slice for platform")
        source = args.framework / slices[0]["LibraryIdentifier"] / slices[0]["LibraryPath"] / "LiveKitWebRTC"
        bundle = args.app / "Contents" if args.platform == "macos" else args.app
        packaged = bundle / "Frameworks/LiveKitWebRTC.framework/LiveKitWebRTC"
        source_identities = binary_identities(source.read_bytes())
        identities = binary_identities(packaged.read_bytes())
        if any(source_identities.get(key) != value for key, value in identities.items()):
            raise ValueError("Packaged SDK code/data differ from the verified rebuilt SDK")
        version = plistlib.loads((bundle / "Info.plist").read_bytes())
        receipt.update({"app": str(args.app.resolve()), "appVersion": version["CFBundleShortVersionString"],
                        "appBuild": version["CFBundleVersion"],
                        "architectures": [{"cpu": key[0], "subtype": key[1], "uuid": value["uuid"]}
                                          for key, value in identities.items()],
                        "matchingSections": sum(len(value["sections"]) for value in identities.values()),
                        "codeAndDataMatch": True,
                        "packagedFrameworkSha256": sha256(packaged)})
    print(json.dumps(receipt, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError) as error:
        print(f"WebRTC verification failed: {error}", file=sys.stderr)
        sys.exit(1)
