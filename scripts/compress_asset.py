#!/usr/bin/env python3
"""Compress an embedded runtime asset with a 4-byte LE length prefix + zlib deflate."""

from __future__ import annotations

import argparse
from pathlib import Path
import struct
import zlib


def compress_bytes(data: bytes, level: int = 9) -> bytes:
    if len(data) > 0xFFFFFFFF:
        raise ValueError("Asset exceeds 4 GiB limit")
    return struct.pack("<I", len(data)) + zlib.compress(data, level)


def decompress_bytes(blob: bytes) -> bytes:
    if len(blob) < 4:
        raise ValueError("Compressed asset too short")
    raw_len = struct.unpack("<I", blob[:4])[0]
    out = zlib.decompress(blob[4:])
    if len(out) != raw_len:
        raise ValueError(f"Decompressed size mismatch: expected {raw_len}, got {len(out)}")
    return out


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("input", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--level", type=int, default=9)
    args = p.parse_args()
    data = args.input.read_bytes()
    blob = compress_bytes(data, level=args.level)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    tmp = args.output.with_suffix(args.output.suffix + ".tmp")
    tmp.write_bytes(blob)
    tmp.replace(args.output)


if __name__ == "__main__":
    main()
