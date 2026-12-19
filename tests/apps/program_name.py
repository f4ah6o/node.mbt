#!/usr/bin/env python3
"""Diagnose CLI display-name selection with an identical binary named node."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from run import ENV, HERE, sha256


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", default=os.getenv("NODE26", "node"))
    parser.add_argument("--runtime", default=HERE.parents[1] / "dist/node-mbt", type=Path)
    parser.add_argument("--modules", default=HERE / "node_modules", type=Path)
    parser.add_argument("--as-node", action="store_true",
                        help="probe an Electron-compatible candidate in Node mode")
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    node = shutil.which(args.node)
    runtime = args.runtime.resolve()
    if not node or not runtime.is_file() or runtime.samefile(node):
        parser.error("supply separate reference and runtime executables")
    digest = sha256(runtime)
    with tempfile.TemporaryDirectory(prefix="node-program-name-") as directory:
        alias = Path(directory) / "node"
        shutil.copy2(runtime, alias)
        if sha256(alias) != digest:
            raise RuntimeError("runtime changed while copying")
        raw = alias.with_suffix(".json")
        command = [sys.executable, "-B", HERE / "run.py", "--node", Path(node).resolve(),
                   "--runtime", alias, "--modules", args.modules.resolve(), "--out", raw, "protobuf"]
        if args.as_node:
            command.insert(-1, "--as-node")
        child = subprocess.run(command, env={**ENV, "TMPDIR": directory})
        if not raw.is_file():
            return child.returncode or 1
        report = json.loads(raw.read_text())
        report.update(mode="run-as-node-program-name" if args.as_node else "native-program-name",
                      original_runtime=str(runtime),
                      original_runtime_sha256=digest, probe_command=list(map(str, command)))
        if report["runtime_sha256"] != digest or sha256(runtime) != digest:
            report["error"] = "runtime changed during this probe"
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
        return child.returncode or int("error" in report)


if __name__ == "__main__":
    raise SystemExit(main())
