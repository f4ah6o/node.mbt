"""Compare channel APIs and optional unmodified Node.js v26.15.0 tests."""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from trace_events import POLICY, trace_cases

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from compare import compare_case, digest


def comparable(result):
    # process.emitWarning prefixes stderr with the current process ID.
    err = re.sub(r"^\(node:\d+\)(?= Warning: )", "(node:<pid>)", result["stderr"], flags=re.M)
    return result["stdout"], err, result["effects"]


def invoke(binary, path, flags):
    # test/common/tmpdir can otherwise refresh a directory in the upstream
    # source tree. Each CLI must get a new, private, initially empty root.
    with tempfile.TemporaryDirectory(prefix="node-mbt-diagnostics-") as directory:
        env = {"PATH": "/nonexistent", "LANG": "C.UTF-8", "TZ": "UTC",
               "TMPDIR": directory, "NODE_TEST_DIR": directory, "NODE_DISABLE_COMPILE_CACHE": "1"}
        argv = [str(binary), *flags, str(path)]
        try:
            result = subprocess.run(argv, env=env, cwd=directory, input="", capture_output=True,
                                    text=True, timeout=15)
            state = "CRASH" if result.returncode < 0 else "EXIT"
            code, out, err = result.returncode, result.stdout, result.stderr
        except subprocess.TimeoutExpired as ex:
            state, code = "TIMEOUT", None
            out, err = (ex.stdout or b"").decode(), (ex.stderr or b"").decode()
        effects = {str(p.relative_to(directory)): digest(p)
                   for p in Path(directory).rglob("*") if p.is_file() and not p.is_symlink()}
    return {"argv": argv, "cwd": directory, "state": state, "exit": code,
            "stdout": out, "stderr": err, "effects": effects}


def official(path, expected, node, runtime):
    record = {"name": path.name, "sha256": expected}
    if not path.is_file() or digest(path) != expected:
        return {**record, "status": "NOT_RUN", "reason": "missing or modified test"}
    flags = ["--expose-gc"] if path.read_text().startswith("// Flags: --expose-gc\n") else []
    reference = invoke(node, path, flags)
    candidate = invoke(runtime, path, flags)
    if reference["exit"] != 0:
        status = "REFERENCE_FAILED"
    elif candidate["state"] != "EXIT":
        status = candidate["state"]
    elif candidate["exit"] != 0:
        status = "UNSUPPORTED" if "not implemented" in candidate["stderr"] else "FAIL"
    elif comparable(reference) != comparable(candidate):
        status = "DIFF"
    else:
        status = "PASS"
    return {**record, "status": status, "reference": reference, "candidate": candidate}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, default=os.getenv("NODE26") or shutil.which("node"))
    parser.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    parser.add_argument("--out", "--output", type=Path)
    parser.add_argument("--official", type=Path, help="extracted Node.js v26.15.0 source root")
    parser.add_argument("--traces-only", action="store_true", help="compare trace_events files and API")
    opts = parser.parse_args()
    if not opts.node or not opts.node.is_file() or not opts.runtime.is_file() or opts.runtime.samefile(opts.node):
        parser.error("specify separate --node and --runtime executables")
    node, runtime = opts.node.resolve(), opts.runtime.resolve()
    upstream = json.loads((HERE / "upstream.json").read_text())
    version = subprocess.check_output([node, "--version"], env={}, text=True).strip()
    if version != upstream["version"]:
        parser.error("expected Node.js v26.15.0")
    results = []
    report = {"mode": "native", "reference": version, "commit": upstream["commit"],
              "normalization": "Compare warning text verbatim after replacing only the per-process (node:PID) prefix.",
              "node_sha256": digest(node), "runtime_sha256": digest(runtime), "tests": results}
    for path in ([] if opts.traces_only else sorted(HERE.glob("*.[cm]js"))):
        result = compare_case("diagnostics/" + path.name, {path.name: path.read_text()}, node, runtime)
        results.append({**result, "kind": "differential"})
    report["trace_policy"] = POLICY
    extensions = report["extensions"] = []
    for row in trace_cases(node, runtime):
        print(row["status"], row["name"], flush=True)
        (extensions if row["kind"] == "extension" else results).append(row)
    if opts.official and not opts.traces_only:
        root = opts.official.resolve() / "test"
        for name, checksum in upstream["files"].items():
            path = root / name
            if name.startswith("common/") and (not path.is_file() or digest(path) != checksum):
                parser.error(f"mismatched test/{name} in --official tree")
        for name, expected in upstream["files"].items():
            if not name.startswith("parallel/"):
                continue
            result = official(root / name, expected, node, runtime)
            print(result["status"], name, flush=True)
            results.append({**result, "kind": "official"})
    report["summary"] = dict(Counter(row["status"] for row in results))
    report["extension_summary"] = dict(Counter(row["status"] for row in extensions))
    if not runtime.is_file() or digest(runtime) != report["runtime_sha256"]:
        report["error"] = "runtime changed during this run; repeat with one build"
    print(report["summary"])
    if opts.out:
        opts.out.parent.mkdir(exist_ok=True, parents=True)
        opts.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    return int("error" in report or any(row["status"] != "PASS" for row in results + extensions))


if __name__ == "__main__":
    raise SystemExit(main())
