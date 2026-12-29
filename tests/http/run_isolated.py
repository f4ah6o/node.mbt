"""Additional original HTTP/1, HTTP/2 and stream programs that may listen on a wildcard address.

Prepare the files offline, then run them as an unprivileged user in a fresh
Linux guest with only loopback. Do not expose the guest to other machines.
"""
import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "upstream"))
import run as upstream

SELECTIONS = {name: HERE.parent / name / "upstream-isolated.json" for name in ("http", "http2", "stream")}
NODE_LINUX_X64 = "8d6c23efd53826dd23137d83c44b504c0909357067947bfc3245513ad42027c6"
COMMON = "d23134719d0facf980644a6d859cf60f3965846ca898b7306652284a2f6b7bf5"


def prepare(archive, tree, suite="http"):
    """Stage only the selected programs and their unmodified Node test helpers."""
    programs = json.loads(SELECTIONS[suite].read_text())
    with tempfile.TemporaryDirectory() as temp:
        source = Path(temp).resolve()
        upstream.prepare(archive, source, programs)
        tree.mkdir(parents=True, exist_ok=False)
        for directory in ("common", "parallel"):
            shutil.copytree(source / "test" / directory, tree / "test" / directory)


def verify_guest():
    if sys.platform != "linux" or os.geteuid() == 0:
        raise RuntimeError("Use an unprivileged Linux guest")
    if {name for _, name in socket.if_nameindex()} != {"lo"}:
        raise RuntimeError("Tests require a guest with only loopback")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))


def compare(opts, on_result):
    verify_guest()
    if upstream.sha(opts.node) != NODE_LINUX_X64:
        raise ValueError("Use the pinned Node.js Linux x86-64 executable")
    version = subprocess.check_output([opts.node, "--version"], text=True, env={}).strip()
    if version != upstream.VERSION:
        raise ValueError(version)
    selection = SELECTIONS[opts.suite]
    programs = json.loads(selection.read_text())
    if opts.case:
        selected = set(opts.case)
        if not selected <= programs.keys():
            raise ValueError("Unknown isolated case")
        programs = {k: v for k, v in programs.items() if k in selected}
    common = opts.tree / "test" / "common"
    files = {str(p.relative_to(common)): upstream.sha(p) for p in common.rglob("*") if p.is_file()}
    if hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest() != COMMON:
        raise ValueError("Changed Node test helpers")
    report = dict(reference=version, commit=upstream.COMMIT, archive=upstream.ARCHIVE,
                  sha256=upstream.SHA, reference_sha256=NODE_LINUX_X64, runtime_sha256=upstream.sha(opts.runtime),
                  suite=opts.suite, selection_sha256=upstream.sha(selection), common_sha256=COMMON,
                  runner_sha256=upstream.sha(Path(upstream.__file__)), timeout=opts.timeout,
                  planned=len(programs), source_sha256={}, tests=[])
    for key, spec in programs.items():
        path = upstream.source_path(key, spec)
        source = opts.tree / "test" / path
        report["source_sha256"][path] = upstream.sha(source)
        if report["source_sha256"][path] != spec["sha256"]:
            raise ValueError(f"Changed test source: {key}")
        row = upstream.exercise(source, spec, opts)
        report["tests"].append(row)
        on_result(row)
    report["summary"] = dict(Counter(t["status"] for t in report["tests"]))
    report["runtime_sha256_after"] = upstream.sha(opts.runtime)
    if report["runtime_sha256_after"] != report["runtime_sha256"] or upstream.sha(opts.node) != NODE_LINUX_X64:
        raise RuntimeError("Executable changed during the comparison")
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", choices=tuple(SELECTIONS), default="http")
    parser.add_argument("--tree", required=True, type=Path)
    parser.add_argument("--prepare", metavar="ARCHIVE", type=Path, help="only prepare a new test tree")
    parser.add_argument("--runtime", type=Path)
    parser.add_argument("--node", type=Path)
    parser.add_argument("--case", action="append")
    parser.add_argument("--out", type=Path)
    opts = parser.parse_args()
    if opts.prepare:
        prepare(opts.prepare, opts.tree, opts.suite)
        return 0
    if not opts.node or not opts.runtime or not opts.out:
        parser.error("Supply --node, --runtime and --out inside the guest")
    opts.runtime = opts.runtime.resolve()
    opts.node = opts.node.resolve()
    opts.tree = opts.tree.resolve()
    opts.timeout = 32
    result = compare(opts, lambda row: print(row["status"], row["name"], flush=True))
    opts.out.write_text(json.dumps(result, indent=2) + "\n")
    print(result["summary"])
    return int(any(t["status"] != "PASS" for t in result["tests"]))


if __name__ == "__main__":
    raise SystemExit(main())
