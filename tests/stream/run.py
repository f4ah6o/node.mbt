"""Differential stream tests. Run from any directory after make."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
OFFICIAL = (
    "test-events-list.js",
    "test-events-listener-count-with-listener.js",
    "test-stream-auto-destroy.js",
    "test-stream-backpressure.js",
    "test-stream-big-push.js",
    "test-stream-duplex.js",
    "test-stream-event-names.js",
    "test-stream-events-prepend.js",
)


def run(cmd, cwd, *, official=False, stdin=""):
    env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "TZ": "UTC"}
    if official:
        env["NODE_TEST_DIR"] = str(cwd)
    try:
        result = subprocess.run(
            [str(p) for p in cmd], cwd=cwd, timeout=10, check=False,
            env=env,
            input=stdin, capture_output=True, text=True,
        )
    except subprocess.TimeoutExpired as exc:
        return {
            "command": list(map(str, cmd)), "status": "TIMEOUT", "code": None,
            "stdout": (exc.stdout or b"").decode(errors="replace"),
            "stderr": (exc.stderr or b"").decode(errors="replace"),
        }
    return {
        "command": result.args, "code": result.returncode,
        "stdout": result.stdout, "stderr": result.stderr,
        "status": ("CRASH" if result.returncode < 0 else
                   "FAIL" if result.returncode else "PASS"),
    }


def helper_failed(stderr):
    """A missing dependency required directly by test/common is not an assertion."""
    if "Require stack:" not in stderr:
        return False
    first = stderr.partition("Require stack:")[2].strip().splitlines()
    return bool(first and "/test/common/" in first[0])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", default=os.environ.get("NODE26", "node"))
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--output", "--out", type=Path)
    parser.add_argument("--suite", action="append", choices=("stream", "readline", "async_hooks"),
                        help="Repeat to run multiple suites. Default: stream.")
    parser.add_argument("--node-source", type=Path,
                        help="Also run unmodified tests from a v26.15.0 source tree")
    args = parser.parse_args()
    node = shutil.which(args.node)
    runtime = args.runtime.resolve()
    if not node or not runtime.is_file():
        parser.error("Pass --node /path/to/node and --runtime /path/to/node-mbt")
    version = run([node, "--version"], HERE)
    if version["stdout"].strip() != "v26.15.0":
        parser.error("Reference must be v26.15.0. Pass --node or set NODE26.")
    report = {
        "reference": version, "runtime": str(runtime), "mode": "native",
        "runtime_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
        "tests": [],
    }
    suites = args.suite or ["stream"]
    scripts = sorted(path for suite in suites for suffix in ("*.cjs", "*.mjs")
                     for path in (HERE.parent / suite).glob(suffix))
    if args.node_source:
        source = args.node_source.resolve() / "test" / "parallel"
        scripts.extend(source / name for name in OFFICIAL)
    for fixture in scripts:
        official = fixture.name in OFFICIAL
        if not fixture.is_file():
            parser.error(f"Missing test {fixture}")
        data = fixture.with_suffix(".stdin")
        stdin = data.read_text() if data.is_file() else ""
        with tempfile.TemporaryDirectory(prefix="node-mbt-stream-") as work:
            expected = run([node, fixture], work, official=official, stdin=stdin)
            actual = run([runtime, fixture], work, official=official, stdin=stdin)
        if expected["status"] != "PASS":
            status = "REFERENCE_FAIL"
        elif official and actual["status"] == "FAIL" and helper_failed(actual["stderr"]):
            status = "HELPER_FAIL"
        elif actual["status"] != "PASS":
            status = actual["status"]
        elif any(expected[field] != actual[field] for field in ("stdout", "stderr", "code")):
            status = "DIFF"
        else:
            status = "PASS"
        report["tests"].append({"name": fixture.name, "status": status,
                                "suite": "node-v26.15.0" if official else fixture.parent.name,
                                "stdin": stdin,
                                "sha256": hashlib.sha256(fixture.read_bytes()).hexdigest(),
                                "reference": expected, "runtime": actual})
        print(f"{status:14} {fixture.name}")
        if status != "PASS":
            print("reference", expected)
            print("runtime  ", actual)
    if args.output:
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    return int(any(t["status"] != "PASS" for t in report["tests"]))


if __name__ == "__main__":
    sys.exit(main())
