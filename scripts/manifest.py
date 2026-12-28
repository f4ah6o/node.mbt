#!/usr/bin/env python3
"""Emit a machine-readable capability manifest for a built node.mbt binary."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
from pathlib import Path
import re
import subprocess


def run_opt(cmd: list[str]) -> str:
    try:
        return subprocess.check_output(cmd, text=True, stderr=subprocess.DEVNULL).strip()
    except Exception:
        return ""


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--binary", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--profile", required=True)
    p.add_argument("--link-flags-file", type=Path, required=True)
    p.add_argument("--compiler", default="cc")
    p.add_argument("--compiler-flags", default="")
    p.add_argument("--js-libs", default="")
    p.add_argument("--enabled-features", default="")
    p.add_argument("--disabled-features", default="")
    args = p.parse_args()

    bin_path = args.binary.resolve()
    raw = bin_path.read_bytes()
    gz_bytes = len(gzip.compress(raw, compresslevel=6))

    dyn_out = run_opt(["readelf", "-d", str(bin_path)])
    dynamic_deps = re.findall(r"\(NEEDED\)\s+Shared library:\s+\[([^\]]+)\]", dyn_out)

    link_flags = args.link_flags_file.read_text().strip().split() if args.link_flags_file.is_file() else []
    static_deps = [f for f in link_flags if f.endswith(".a")]
    native_deps = [f for f in link_flags if f.startswith("-l")]
    providers = {}
    for component, libraries, forbidden in (
        ('uv', ('libuv.a',), ('libuv.so',)),
        ('openssl', ('libssl.a', 'libcrypto.a'), ('libssl.so', 'libcrypto.so')),
    ):
        prefix = Path('build') / ('compat-' + component)
        linked = [str(prefix / name) for name in libraries if str(prefix / name) in static_deps]
        if not linked:
            continue
        if len(linked) != len(libraries) or any(dep.startswith(forbidden) for dep in dynamic_deps):
            raise SystemExit('Native provider linking mismatch: ' + component)
        metadata = json.loads((prefix / 'manifest.json').read_text())
        for name in libraries:
            if metadata['libraries'][name] != sha256_file(prefix / name):
                raise SystemExit('Native provider hash mismatch: ' + name)
        providers[component] = metadata

    enabled = [x for x in args.enabled_features.split(",") if x]
    disabled = [x for x in args.disabled_features.split(",") if x]
    included_builtins = [Path(x).stem for x in args.js_libs.split() if x]

    manifest = {
        "schemaVersion": 1,
        "sourceSha": run_opt(["git", "rev-parse", "HEAD"]),
        "profile": args.profile,
        "enabledFeatures": enabled,
        "disabledFeatures": disabled,
        "includedBuiltins": included_builtins,
        "nativeDependencies": native_deps,
        "staticDependencies": static_deps,
        "nativeProviders": providers,
        "dynamicDependencies": dynamic_deps,
        "compiler": args.compiler,
        "compilerFlags": args.compiler_flags,
        "linkerFlags": " ".join(link_flags),
        "toolchain": {
            "cc": run_opt([args.compiler, "--version"]).splitlines()[0] if run_opt([args.compiler, "--version"]) else "",
            "moon": run_opt(["moon", "--version"]),
        },
        "binarySha256": sha256_file(bin_path),
        "binaryBytes": len(raw),
        "compressedBytes": gz_bytes,
        "compatibilityStatus": "full" if args.profile == "full" else f"profile-scoped:{args.profile}",
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main()
