"""Unpack only the pinned, standalone CommonJS lexer and its notice."""
import argparse
import hashlib
from pathlib import Path
import tarfile

ARCHIVE_SHA256 = "b41e7fba2d7ecb25d3a6155bb6a4308023ac1df783e05ae078d3e24340235f4b"
PREFIX = "node-v26.15.0/deps/merve/"
FILES = {
    "merve.cpp": "d6aa8a639c60824ea52c0e0fabc6c0f9633f8cc14a7cf1ff92f5e171590a760d",
    "merve.h": "572c2ac6d81aac760f659b945756e7b3d02d1010e38f9ee7425e0830f8ce19bb",
    "merve_c.h": "0f302ff85268ac2704b473037e3e11a035880d7c9fc46c90ab296c15d5a376c8",
    "LICENSE-MIT": "cd7b1dbf8003a68f06d4fc84afa797d6e7a5d5d64b2ccd381485f711620dd60a",
}


def extract(archive: Path, out: Path):
    with archive.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != ARCHIVE_SHA256:
            raise SystemExit("Expected the official Node.js v26.15.0 source archive")
    remaining = {PREFIX + name: name for name in FILES}
    inputs = {}
    with tarfile.open(archive, "r|xz") as source:
        for member in source:
            if member.name not in remaining:
                continue
            name = remaining.pop(member.name)
            if not member.isfile() or member.size > 128 * 1024:
                raise SystemExit("Invalid merve file: " + name)
            data = source.extractfile(member).read()
            if hashlib.sha256(data).hexdigest() != FILES[name]:
                raise SystemExit("Unexpected merve input: " + name)
            inputs[name] = data
            if not remaining:
                break
    if remaining:
        raise SystemExit("Missing merve files: " + ", ".join(remaining.values()))
    out.mkdir(parents=True, exist_ok=True)
    for name, data in inputs.items():
        (out / name).write_bytes(data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    extract(args.archive, args.out)
