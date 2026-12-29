"""Run identical binary and text cases through Node and the Linux Native CLI."""

import argparse
from collections import Counter
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CASES = ("binary", "alignment", "search", "deprecation", "lengths", "numeric", "encoding", "encoding-options", "fill", "large-text", "large-store", "decoder", "legacy", "errors", "blob", "blob-ranges", "clone")
# Small unmodified upstream tests. Keep these separate from the local cases.
MANIFEST = json.loads(Path(__file__).with_name("upstream.json").read_text())
OFFICIAL = {name.removeprefix("parallel/"): digest
            for name, digest in MANIFEST["files"].items() if name.startswith("parallel/")}


def run(executable, args, cwd, timeout=60):
    argv = [str(executable), *map(str, args)]
    # Never pass on credentials, and give Node's test helpers only a scratch directory.
    env = {"PATH": "/nonexistent", "LC_ALL": "C.UTF-8", "NODE_TEST_DIR": cwd,
           "NODE_DISABLE_COMPILE_CACHE": "1"}
    start = time.monotonic()
    try:
        proc = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, timeout=timeout)
        return dict(argv=argv, exit=proc.returncode, stdout=proc.stdout.decode(), stderr=proc.stderr.decode(),
                    seconds=round(time.monotonic() - start, 3), timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        return dict(argv=argv, exit=None, stdout=(exc.stdout or b"").decode(errors="replace"),
                    stderr=(exc.stderr or b"").decode(errors="replace"),
                    seconds=round(time.monotonic() - start, 3), timeout=timeout)


def classify(reference, runtime):
    if reference["exit"] != 0:
        return "REFERENCE_FAILURE"
    if runtime["exit"] is None:
        return "TIMEOUT"
    if runtime["exit"] < 0:
        return "CRASH"
    if runtime["exit"] != 0:
        return "UNSUPPORTED" if "not implemented" in runtime["stderr"] else "FAIL"
    # Legacy Buffer() emits a deprecation warning tagged with the process ID.
    def warning_text(record):
        return re.sub(r"(?m)^\(node:\d+\) \[DEP0005\]", "(node:<pid>) [DEP0005]", record["stderr"])
    def test_text(record):
        text = record["stdout"]
        if re.search(r"(?m)^ℹ duration_ms [0-9.]+$", text):
            text = re.sub(r"(?m)^(\s*✔ .+) \([0-9.]+ms\)$", r"\1 (<time>ms)", text)
            text = re.sub(r"(?m)^ℹ duration_ms [0-9.]+$", "ℹ duration_ms <time>", text)
        return text
    if test_text(reference) != test_text(runtime) or warning_text(reference) != warning_text(runtime):
        return "DIFF"
    return "PASS"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--node", type=Path, default=os.getenv("NODE_REFERENCE") or shutil.which("node"))
    parser.add_argument("--official", type=Path, help="Node.js v26.15.0 source root to include official cases")
    parser.add_argument("--out", type=Path, help="preserve commands, outputs, and results as JSON")
    args = parser.parse_args()
    if not args.node or not args.node.is_file() or not args.runtime.is_file():
        parser.error("set --node to a v26.15.0 binary and --runtime to a built node-mbt")
    node, runtime = args.node.resolve(), args.runtime.resolve()
    if node.samefile(runtime):
        parser.error("reference and candidate must be distinct executables")
    before = hashlib.sha256(runtime.read_bytes()).hexdigest()
    helpers = {}
    with tempfile.TemporaryDirectory(prefix="node-mbt-buffer-") as cwd:
        version = run(node, ["--version"], cwd)
        if version["exit"] != 0 or version["stdout"].strip() != "v26.15.0":
            parser.error("reference must be Node.js v26.15.0")
        engine = run(runtime, ["-p", "JSON.stringify(process.versions)"], cwd)
        records = []
        tests = [("differential", HERE / (name + ".cjs")) for name in CASES]
        if args.official:
            directory = args.official.resolve() / "test" / "parallel"
            for name, digest in MANIFEST["files"].items():
                if name.startswith("parallel/"):
                    continue
                helper = directory.parent / name
                helpers[name] = helper.is_file() and hashlib.sha256(helper.read_bytes()).hexdigest() == digest
            if not all(helpers.values()):
                parser.error("missing or modified test helpers: " + ", ".join(k for k in helpers if not helpers[k]))
            tests.extend(("official", directory / name) for name in OFFICIAL)
        for kind, path in tests:
            if not path.is_file():
                record = dict(kind=kind, name=path.name, status="NOT_RUN", reason="missing file")
            elif kind == "official" and hashlib.sha256(path.read_bytes()).hexdigest() != OFFICIAL[path.name]:
                record = dict(kind=kind, name=path.name, status="NOT_RUN", reason="source hash mismatch")
            else:
                flags = MANIFEST.get("flags", {}).get("parallel/" + path.name, []) if kind == "official" else []
                reference = run(node, [*flags, path], cwd)
                result = run(runtime, [*flags, path], cwd)
                status = classify(reference, result)
                record = dict(kind=kind, name=path.name, status=status,
                              sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
                              reference=reference, runtime=result)
            records.append(record)
            print(record["status"], "buffer/" + path.name, flush=True)
        unchanged = before == hashlib.sha256(runtime.read_bytes()).hexdigest()
        if args.out:
            summary = {kind: dict(Counter(row["status"] for row in records if row["kind"] == kind))
                       for kind in ("differential", "official")}
            data = dict(node=version, engine=engine, binary_sha256=before, runtime_unchanged=unchanged,
                        helpers=helpers, summary=summary, results=records,
                        normalization="Only node:test pass and summary durations and the DEP0005 process ID.")
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return int(not unchanged or engine["exit"] != 0 or any(record["status"] != "PASS" for record in records))


if __name__ == "__main__":
    raise SystemExit(main())
