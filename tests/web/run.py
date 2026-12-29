#!/usr/bin/env python3
"""Compare Web API behavior in the native CLI and a pinned Node release."""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
ENV = {"LANG": "C.UTF-8", "TZ": "UTC", "PATH": "", "NODE_DISABLE_COMPILE_CACHE": "1"}


FLAGS = {
    "data-processing.mjs": ["--expose-internals"],
    "gc-observer.mjs": ["--expose-gc", "--no-warnings"],
    "test-performance-gc.js": ["--expose-gc", "--no-warnings"],
    "eventsource.mjs": ["--experimental-eventsource", "--no-warnings"],
    "eventsource-http.mjs": ["--experimental-eventsource", "--no-warnings"],
    "test-eventsource.js": ["--experimental-eventsource"],
    "test-websocket-disabled.js": ["--no-experimental-websocket"],
}


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def comparable(fixture, result):
    out = result["stdout"]
    if fixture.name in ("test-fetch-mock.js", "test-webstorage.js"):
        # The node:test reporter prints individual and total durations.
        out = re.sub(r"\([0-9.]+ms\)$", "(<duration>ms)", out, flags=re.MULTILINE)
        out = re.sub(r"^ℹ duration_ms [0-9.]+$", "ℹ duration_ms <duration>", out, flags=re.MULTILINE)
    return result["code"], out, result["stderr"]


def invoke(command, cwd):
    try:
        p = subprocess.run(command, cwd=cwd, env={**ENV, "TMPDIR": str(cwd), "NODE_TEST_DIR": str(cwd)},
                           timeout=60 if Path(command[-1]).name == "test-webstorage.js" else 20,
                           stdin=subprocess.DEVNULL, capture_output=True)
        code, out, err = p.returncode, p.stdout, p.stderr
        status = "PASS" if not code else "CRASH" if code < 0 else "FAIL"
    except subprocess.TimeoutExpired as exc:
        code, status = None, "TIMEOUT"
        out, err = exc.stdout or b"", exc.stderr or b""
    return {"command": list(map(str, command)), "cwd": str(cwd), "code": code, "status": status,
            "stdout": out.decode("utf-8", "backslashreplace"), "stderr": err.decode("utf-8", "backslashreplace")}


def record(report, name, kind, fixture, expected, actual):
    status = actual["status"]
    reason = ""
    if expected["status"] != "PASS":
        if "listen EPERM" in expected["stderr"] or "listen EACCES" in expected["stderr"]:
            status, reason = "NOT_RUN", "reference cannot bind a dynamic loopback port"
        elif "uv_interface_addresses returned Unknown system error 1 " in expected["stderr"]:
            status, reason = "NOT_RUN", "Node test/common could not inspect network interfaces"
        else:
            status, reason = "REFERENCE_FAIL", expected["status"]
    elif status == "PASS":
        if comparable(fixture, expected) != comparable(fixture, actual):
            status = "DIFF"
    elif status == "FAIL" and "not implemented in node.mbt" in actual["stderr"]:
        status = "UNSUPPORTED"
    report["tests"].append({"name": name, "kind": kind, "status": status, "reason": reason,
                            "input_sha256": digest(fixture),
                            "reference": expected, "candidate": actual})
    print(status, name, reason, flush=True)


def storage_pairs(report, node, runtime):
    """Read the other implementation's file on each subsequent invocation."""
    fixture = HERE / "fixtures/storage-file.cjs"
    with tempfile.TemporaryDirectory(prefix="node-storage-a-") as left, \
            tempfile.TemporaryDirectory(prefix="node-storage-b-") as right:
        for mode in ("disabled", "unconfigured", "lazy", "write", "read", "change",
                     "worker", "quota", "clear", "empty"):
            flags = ["--localstorage-file=storage.db"]
            if mode == "disabled":
                flags.insert(0, "--no-webstorage")
            elif mode == "unconfigured":
                flags = ["--no-warnings"]
            elif mode in ("write", "change"):
                flags = ["--localstorage-file", "storage.db"]
            expected = invoke([node, *flags, fixture, mode], left)
            actual = invoke([runtime, *flags, fixture, mode], right)
            record(report, "storage/" + mode, "storage", fixture, expected, actual)
            left, right = right, left


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", default=os.getenv("NODE26", "node"))
    parser.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    parser.add_argument("--out", "--output", type=Path)
    parser.add_argument("--official", type=Path, help="Node.js v26.15.0 source release")
    parser.add_argument("--official-loopback", action="store_true",
                        help="also run official tests that listen on a dynamic loopback port")
    opts = parser.parse_args()
    node = shutil.which(opts.node)
    runtime = opts.runtime.resolve()
    if not node or not runtime.is_file() or Path(node).samefile(runtime):
        parser.error("supply separate reference and runtime executables")
    version = invoke([node, "--version"], HERE)
    if version["stdout"].strip() != "v26.15.0":
        parser.error("set --node or NODE26 to Node v26.15.0")
    version["sha256"] = digest(Path(node))
    upstream = json.loads((HERE / "upstream.json").read_text())
    if opts.official_loopback and not opts.official:
        parser.error("--official-loopback requires --official")
    report = {"mode": "native", "reference": version, "runtime": str(runtime),
              "runtime_sha256": digest(runtime), "commit": upstream["commit"],
              "normalization": "Mask only node:test durations in official Fetch and Web Storage tests. Fixtures compare URL paths without assigned ports and validate each generated multipart boundary.",
              "env": {**ENV, "TMPDIR": "<cwd>", "NODE_TEST_DIR": "<cwd>"}, "tests": []}
    inputs = [(path, "differential") for path in sorted(HERE.glob("*.[cm]js"))]
    if opts.official:
        root = opts.official.resolve() / "test"
        for name, expected in upstream["files"].items():
            if name in upstream["loopback"] and not opts.official_loopback:
                continue
            path = root / name
            if not path.is_file() or digest(path) != expected:
                parser.error(f"missing or modified Node.js test file {name}")
            if name.startswith("parallel/"):
                inputs.append((path, "official"))
    for fixture, kind in inputs:
        with tempfile.TemporaryDirectory(prefix="node-mbt-web-") as temp:
            flags = FLAGS.get(fixture.name, [])
            expected = invoke([node, *flags, fixture], temp)
            actual = invoke([runtime, *flags, fixture], temp)
        record(report, fixture.name, kind, fixture, expected, actual)
    storage_pairs(report, node, runtime)
    report["summary"] = dict(Counter(entry["status"] for entry in report["tests"]))
    if not runtime.is_file() or digest(runtime) != report["runtime_sha256"]:
        report["error"] = "runtime changed during this run; repeat with one build"
    print(report["summary"])
    if opts.out:
        opts.out.parent.mkdir(exist_ok=True, parents=True)
        opts.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    return int("error" in report or any(t["status"] != "PASS" for t in report["tests"]))


if __name__ == "__main__":
    raise SystemExit(main())
