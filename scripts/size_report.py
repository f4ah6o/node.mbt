#!/usr/bin/env python3
"""Binary forensics & size breakdown tool for node.mbt executables.

Produces machine-readable JSON and human-readable Markdown covering:
- Raw, stripped, and single-binary compressed (gzip, xz) sizes
- ELF section breakdown (.text, .rodata, .data, .bss, .debug_*, .symtab, etc.)
- Linker map component breakdown (actual linked contribution, not archive size)
- Top 50 largest symbols (via nm)
- Dynamic library dependency inventory (via readelf -d)
"""

from __future__ import annotations

import argparse
from collections import defaultdict
import gzip
import hashlib
import json
import lzma
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_sections(bin_path: Path) -> list[dict]:
    out = subprocess.check_output(["readelf", "-SW", str(bin_path)], text=True)
    sections = []
    for line in out.splitlines():
        m = re.match(
            r"\s*\[\s*\d+\]\s+(\S+)\s+(\S+)\s+[0-9a-f]+\s+[0-9a-f]+\s+([0-9a-f]+)",
            line,
        )
        if m:
            name, stype, size_hex = m.group(1), m.group(2), m.group(3)
            sz = int(size_hex, 16)
            sections.append({"name": name, "type": stype, "bytes": sz})
    return sections


def parse_dynamic_deps(bin_path: Path) -> list[str]:
    out = subprocess.check_output(["readelf", "-d", str(bin_path)], text=True)
    return re.findall(r"\(NEEDED\)\s+Shared library:\s+\[([^\]]+)\]", out)


def parse_top_symbols(bin_path: Path, limit: int = 50) -> list[dict]:
    try:
        out = subprocess.check_output(
            ["nm", "--size-sort", "--reverse-sort", "--radix=d", "-C", str(bin_path)],
            text=True,
            stderr=subprocess.DEVNULL,
        )
    except subprocess.CalledProcessError:
        return []
    syms = []
    for line in out.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) == 3 and parts[0].isdigit():
            syms.append({"bytes": int(parts[0]), "type": parts[1], "name": parts[2]})
            if len(syms) >= limit:
                break
    return syms


def classify_object(src: str) -> str:
    if "libwasmtime.a" in src:
        return "Wasmtime"
    if "sqlite3.o" in src or "sqlite.o" in src:
        return "SQLite"
    if "qjs-" in src:
        return "QuickJS"
    if "embedded.o" in src:
        return "Embedded JS & Amaro"
    if "libcompat-z.a" in src:
        return "compat-zlib"
    if "host.a(" in src:
        return "Native host & adapters"
    if any(tok in src for tok in ("_build/", "moonbit", ".mbt", "native.exe", "libmoonbit", "/.moon/")):
        return "MoonBit runtime & generated"
    return "Other"


def parse_linker_map(map_path: Path) -> dict[str, dict]:
    if not map_path or not map_path.is_file():
        return {}
    comp_total: dict[str, int] = defaultdict(int)
    comp_secs: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    cur_sec = None
    in_mem_map = False
    with map_path.open("r", errors="replace") as f:
        for line in f:
            if line.startswith("Linker script and memory map"):
                in_mem_map = True
                continue
            if not in_mem_map:
                continue
            m_sec = re.match(r"^(\.[A-Za-z0-9_.-]+)\s+0x[0-9a-f]+\s+0x([0-9a-f]+)", line)
            if m_sec:
                cur_sec = m_sec.group(1)
                continue
            m_in = re.match(r"^\s+(?:\S+\s+)?0x[0-9a-f]+\s+0x([0-9a-f]+)\s+(.+)$", line)
            if m_in and cur_sec and not cur_sec.startswith(".debug") and cur_sec != ".bss":
                sz = int(m_in.group(1), 16)
                src = m_in.group(2).strip()
                if sz == 0 or src.startswith(("load address", "*fill*", "0x", "PROVIDE")):
                    continue
                comp = classify_object(src)
                comp_total[comp] += sz
                comp_secs[comp][cur_sec] += sz
    result = {}
    for comp, total in sorted(comp_total.items(), key=lambda x: -x[1]):
        result[comp] = {
            "bytes": total,
            "sections": dict(sorted(comp_secs[comp].items(), key=lambda x: -x[1])),
        }
    return result


def measure_stripped_and_compressed(bin_path: Path, compute_xz: bool = False) -> dict:
    raw = bin_path.read_bytes()
    gzip_raw = len(gzip.compress(raw, compresslevel=6))
    xz_raw = len(lzma.compress(raw, preset=3)) if compute_xz else None

    stripped_bytes = None
    stripped_gzip = None
    stripped_xz = None
    strip_bin = shutil.which("strip")
    if strip_bin:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td) / "stripped"
            shutil.copy2(bin_path, tmp)
            subprocess.run([strip_bin, "--strip-unneeded", str(tmp)], check=True)
            sdata = tmp.read_bytes()
            stripped_bytes = len(sdata)
            stripped_gzip = len(gzip.compress(sdata, compresslevel=6))
            if compute_xz:
                stripped_xz = len(lzma.compress(sdata, preset=3))

    return {
        "rawBytes": len(raw),
        "gzip6Bytes": gzip_raw,
        "xz3Bytes": xz_raw,
        "strippedUnneededBytes": stripped_bytes,
        "strippedGzip6Bytes": stripped_gzip,
        "strippedXz3Bytes": stripped_xz,
    }


def format_mib(n: int | None) -> str:
    if n is None:
        return "N/A"
    return f"{n / 1048576:.2f} MiB ({n:,} B)"


def render_markdown(report: dict) -> str:
    s = report["sizes"]
    lines = [
        f"# Binary Size Report: `{report['binary']}`",
        "",
        f"- **SHA-256**: `{report['sha256']}`",
        f"- **Raw size**: {format_mib(s['rawBytes'])}",
        f"- **Stripped (`--strip-unneeded`)**: {format_mib(s['strippedUnneededBytes'])}",
        f"- **Single-binary gzip -6 (raw)**: {format_mib(s['gzip6Bytes'])}",
        f"- **Single-binary gzip -6 (stripped)**: {format_mib(s['strippedGzip6Bytes'])}",
    ]
    if s.get("xz3Bytes") is not None:
        lines.append(f"- **Single-binary xz -3 (raw)**: {format_mib(s['xz3Bytes'])}")
        lines.append(f"- **Single-binary xz -3 (stripped)**: {format_mib(s['strippedXz3Bytes'])}")
    lines += [
        f"- **Dynamic dependencies ({len(report['dynamicDependencies'])})**: "
        + ", ".join(f"`{d}`" for d in report["dynamicDependencies"]),
        "",
        "## Section Summary",
        "",
        "| Category | Bytes | MiB | Share |",
        "|---|---:|---:|---:|",
    ]
    total = s["rawBytes"] or 1
    for k, v in report["sectionSummary"].items():
        lines.append(f"| {k} | {v:,} | {v / 1048576:.2f} | {100.0 * v / total:.1f}% |")

    if report["components"]:
        lines += [
            "",
            "## Component Breakdown (Linker Map, Non-Debug / Non-BSS)",
            "",
            "| Component | Bytes | MiB | Share |",
            "|---|---:|---:|---:|",
        ]
        ctotal = sum(c["bytes"] for c in report["components"].values()) or 1
        for comp, info in report["components"].items():
            b = info["bytes"]
            lines.append(f"| {comp} | {b:,} | {b / 1048576:.2f} | {100.0 * b / ctotal:.1f}% |")

    if report["topSymbols"]:
        lines += [
            "",
            f"## Top {min(20, len(report['topSymbols']))} Largest Symbols",
            "",
            "| Rank | Bytes | Type | Symbol |",
            "|---:|---:|---|---|",
        ]
        for i, sym in enumerate(report["topSymbols"][:20], 1):
            name = sym["name"].replace("|", "\\|")
            if len(name) > 90:
                name = name[:87] + "..."
            lines.append(f"| {i} | {sym['bytes']:,} | `{sym['type']}` | `{name}` |")

    return "\n".join(lines) + "\n"


def main() -> None:
    parser = argparse.ArgumentParser(description="Analyze node.mbt binary size and composition.")
    parser.add_argument("binary", type=Path, help="Path to ELF executable")
    parser.add_argument("--map", type=Path, default=None, help="Path to GNU ld linker map file")
    parser.add_argument("--json-out", type=Path, default=None, help="Write JSON report to path")
    parser.add_argument("--md-out", type=Path, default=None, help="Write Markdown report to path")
    parser.add_argument("--xz", action="store_true", help="Also measure xz -3 compression")
    parser.add_argument("--top-symbols", type=int, default=50, help="Number of largest symbols to record")
    args = parser.parse_args()

    bin_path = args.binary.resolve()
    if not bin_path.is_file():
        raise SystemExit(f"Binary not found: {bin_path}")

    sections = parse_sections(bin_path)
    sec_by_name = {s["name"]: s["bytes"] for s in sections}
    debug_bytes = sum(s["bytes"] for s in sections if s["name"].startswith(".debug"))
    sym_bytes = sec_by_name.get(".symtab", 0) + sec_by_name.get(".strtab", 0)
    bss_bytes = sum(s["bytes"] for s in sections if s["type"] == "NOBITS")
    eh_bytes = sec_by_name.get(".eh_frame", 0) + sec_by_name.get(".eh_frame_hdr", 0) + sec_by_name.get(".gcc_except_table", 0)
    rel_bytes = sec_by_name.get(".rela.dyn", 0) + sec_by_name.get(".rela.plt", 0) + sec_by_name.get(".data.rel.ro", 0)
    text_bytes = sec_by_name.get(".text", 0)
    rodata_bytes = sec_by_name.get(".rodata", 0)
    data_bytes = sec_by_name.get(".data", 0)

    report = {
        "schemaVersion": 1,
        "binary": str(args.binary),
        "sha256": sha256_file(bin_path),
        "sizes": measure_stripped_and_compressed(bin_path, compute_xz=args.xz),
        "sectionSummary": {
            ".text": text_bytes,
            ".rodata": rodata_bytes,
            ".data": data_bytes,
            ".bss (NOBITS, runtime only)": bss_bytes,
            ".eh_frame + .gcc_except_table": eh_bytes,
            "relocations + .data.rel.ro": rel_bytes,
            ".debug_*": debug_bytes,
            ".symtab + .strtab": sym_bytes,
        },
        "sections": sorted([s for s in sections if s["bytes"] > 0], key=lambda x: -x["bytes"]),
        "components": parse_linker_map(args.map) if args.map else {},
        "dynamicDependencies": parse_dynamic_deps(bin_path),
        "topSymbols": parse_top_symbols(bin_path, limit=args.top_symbols),
    }

    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(report, indent=2) + "\n")
    md = render_markdown(report)
    if args.md_out:
        args.md_out.parent.mkdir(parents=True, exist_ok=True)
        args.md_out.write_text(md)
    print(md)


if __name__ == "__main__":
    main()
