#!/usr/bin/env python3
"""Compare Fetch API behavior in the native CLI and a pinned Node release."""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
ENV = {"LANG": "C.UTF-8", "TZ": "UTC", "PATH": "", "NODE_DISABLE_COMPILE_CACHE": "1"}


def invoke(command, cwd):
    try:
        p = subprocess.run(command, cwd=cwd, env={**ENV, "TMPDIR": str(cwd)}, timeout=15,
                           stdin=subprocess.DEVNULL, capture_output=True)
        code, out, err = p.returncode, p.stdout, p.stderr
        status = "PASS" if not code else "CRASH" if code < 0 else "FAIL"
    except subprocess.TimeoutExpired as exc:
        code, status = None, "TIMEOUT"
        out, err = exc.stdout or b"", exc.stderr or b""
    return {"command": list(map(str, command)), "cwd": str(cwd), "code": code, "status": status,
            "stdout": out.decode("utf-8", "backslashreplace"), "stderr": err.decode("utf-8", "backslashreplace")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", default=os.getenv("NODE26", "node"))
    parser.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    parser.add_argument("--out", "--output", type=Path)
    opts = parser.parse_args()
    node = shutil.which(opts.node)
    runtime = opts.runtime.resolve()
    if not node or not runtime.is_file() or Path(node).samefile(runtime):
        parser.error("supply separate reference and runtime executables")
    version = invoke([node, "--version"], HERE)
    if version["stdout"].strip() != "v26.15.0":
        parser.error("set --node or NODE26 to Node v26.15.0")
    version["sha256"] = hashlib.sha256(Path(node).read_bytes()).hexdigest()
    report = {"mode": "native", "reference": version, "runtime": str(runtime),
              "runtime_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
              "normalization": "No transcript rewriting. Compare URL paths without the dynamically assigned port and validate multipart framing against each generated boundary.",
              "env": {**ENV, "TMPDIR": "<cwd>"}, "tests": []}
    for fixture in sorted([*HERE.glob("*.cjs"), *HERE.glob("*.mjs")]):
        with tempfile.TemporaryDirectory(prefix="node-mbt-web-") as temp:
            expected = invoke([node, fixture], temp)
            actual = invoke([runtime, fixture], temp)
        status = actual["status"]
        reason = ""
        if expected["status"] != "PASS":
            if "listen EPERM" in expected["stderr"] or "listen EACCES" in expected["stderr"]:
                status, reason = "NOT_RUN", "reference cannot bind a dynamic loopback port"
            else:
                status, reason = "REFERENCE_FAIL", expected["status"]
        elif status == "PASS":
            if any(expected[field] != actual[field] for field in ("code", "stdout", "stderr")):
                status = "DIFF"
        elif status == "FAIL" and "not implemented in node.mbt" in actual["stderr"]:
            status = "UNSUPPORTED"
        report["tests"].append({"name": fixture.name, "status": status, "reason": reason,
                                "input_sha256": hashlib.sha256(fixture.read_bytes()).hexdigest(),
                                "reference": expected, "candidate": actual})
        print(status, fixture.name, reason, flush=True)
    report["summary"] = dict(Counter(entry["status"] for entry in report["tests"]))
    if not runtime.is_file() or hashlib.sha256(runtime.read_bytes()).hexdigest() != report["runtime_sha256"]:
        report["error"] = "runtime changed during this run; repeat with one build"
    print(report["summary"])
    if opts.out:
        opts.out.parent.mkdir(exist_ok=True, parents=True)
        opts.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    return int("error" in report or any(t["status"] != "PASS" for t in report["tests"]))


if __name__ == "__main__":
    raise SystemExit(main())
