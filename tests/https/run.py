#!/usr/bin/env python3
"""HTTPS authentication, socket partitioning, and cross-process loopback tests."""

import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
# Share the external-client process lifecycle and its comparison rules with
# HTTP/2. Both fixtures require a fresh CA and OS-assigned loopback ports.
runner = runpy.run_path(str(HERE.parent / "http2" / "run.py"))
make_credentials = runpy.run_path(str(HERE.parent / "tls" / "fixtures.py"))["make_credentials"]


def exercise(server, client, kind):
    with tempfile.TemporaryDirectory(prefix="node-mbt-https-") as temp:
        cwd = Path(temp)
        for source in [*HERE.glob("*.cjs"), HERE.parent / "http2" / "duplex.cjs"]:
            shutil.copyfile(source, cwd / source.name)
        if kind == "tls":
            return runner["exchange"](server, client, kind, cwd)
        if kind in ("memory", "authority"):
            make_credentials(cwd)
        name = "client" if kind in ("memory", "authority") else kind
        return {name: runner["run"]([server, kind + ".cjs"], cwd)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--node", type=Path, default=os.getenv("NODE", shutil.which("node") or "node"))
    parser.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--mode", choices=("all", "protocol", "tcp"), default="all")
    args = parser.parse_args()
    node = args.node.resolve()
    runtime = args.runtime.resolve()
    version = subprocess.check_output([node, "--version"], env=runner["ENV"], text=True).strip()
    if version != runner["PIN"]:
        parser.error(f"expected {runner['PIN']}, found {version} (use --node)")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    report = {"node": version, "runtime_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
              "normalization": "Only the dynamically assigned port after LISTEN in server stdout. "
                               "Selected headers, reuse, ALPN, status, certificate rejection codes, "
                               "and bodies are compared. Binary echo checked byte for byte before "
                               "reporting the size. No TLS materials retained.",
              "cases": []}
    cases = []
    if args.mode != "tcp":
        cases.extend((name, name, runtime, runtime) for name in ("metadata", "memory", "authority"))
    if args.mode != "protocol":
        cases.extend([("tls-server", "tls", runtime, node), ("tls-client", "tls", node, runtime),
                      ("tls-both", "tls", runtime, runtime)])
    references = {}
    for case, name, server, client in cases:
        if name not in references:
            references[name] = exercise(node, node, name)
        reference = references[name]
        actual = exercise(server, client, name)
        status = runner["classify"](reference, actual)
        report["cases"].append({"case": case, "status": status, "reference": reference, "actual": actual})
        report["summary"] = dict(Counter(row["status"] for row in report["cases"]))
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        print(case, status, flush=True)
    print(report["summary"])
    return int(report["summary"].get("PASS", 0) != len(cases))


if __name__ == "__main__":
    raise SystemExit(main())
