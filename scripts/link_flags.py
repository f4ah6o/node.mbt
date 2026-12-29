#!/usr/bin/env python3
"""Generate profile-specific linker flags (build/link.flags) and capability manifest."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import subprocess


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def build_flags(args: argparse.Namespace) -> list[str]:
    # Let libuv retain the original Linux argv area for process.title before
    # the generated MoonBit entry point consumes the copied arguments.
    flags = ["build/host.a", "-Wl,--wrap=main"]
    if args.wasm:
        flags.append(args.wasm_lib)
    if args.addon:
        # Native addons may call libuv functions through its public ABI even
        # if no built-in adapter directly references those symbols.
        flags.extend(["-Wl,--whole-archive", "build/compat-uv/libuv.a", "-Wl,--no-whole-archive",
                      "-Wl,--export-dynamic-symbol=uv_*"])
    else:
        flags.append("build/compat-uv/libuv.a")
    flags.extend(["-ldl", "-lrt"])
    if args.tls:
        flags.extend(["build/compat-openssl/libssl.a", "build/compat-openssl/libcrypto.a"])
    flags.append("-lresolv")
    if args.http2:
        flags.append("-lnghttp2")
    if args.zlib or args.compress_assets:
        flags.append("build/compat-zlib/libcompat-z.a")
    # ICU is used by intl, buffer, dns, and addon
    flags.extend(["-licui18n", "-licuuc", "-licudata"])
    # The standalone CommonJS lexer uses C++ in every profile.
    flags.append("-lstdc++")
    if args.zlib:
        flags.extend(["-lbrotlienc", "-lbrotlidec", "-lbrotlicommon", "-lzstd"])
    flags.extend(["-lm", "-lpthread"])
    if args.addon or args.wasm:
        flags.append("-ldl")
    if args.addon:
        flags.append("-Wl,--export-dynamic-symbol-list=build/addon/exports.list")
    if args.gc_sections:
        flags.append("-Wl,--gc-sections")
        flags.append("-Wl,--as-needed")
    flags.append(f"-Wl,-Map={args.map_file}")
    return flags


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--map-file", default="build/node-mbt.map")
    p.add_argument("--wasm-lib", default=".deps/wasmtime-v51.0.2-x86_64-linux-c-api/lib/libwasmtime.a")
    p.add_argument("--wasm", type=int, default=1)
    p.add_argument("--amaro", type=int, default=1)
    p.add_argument("--sqlite", type=int, default=1)
    p.add_argument("--http2", type=int, default=1)
    p.add_argument("--zlib", type=int, default=1)
    p.add_argument("--tls", type=int, default=1)
    p.add_argument("--intl", type=int, default=1)
    p.add_argument("--addon", type=int, default=1)
    p.add_argument("--compress-assets", type=int, default=1)
    p.add_argument("--gc-sections", type=int, default=1)
    args = p.parse_args()

    if args.amaro and not args.wasm:
        raise SystemExit("Invalid feature combination: NM_FEAT_AMARO=1 requires NM_FEAT_WASM=1")

    flags = build_flags(args)
    content = " ".join(flags) + "\n"
    args.out.parent.mkdir(parents=True, exist_ok=True)
    if not args.out.exists() or args.out.read_text() != content:
        args.out.write_text(content)


if __name__ == "__main__":
    main()
