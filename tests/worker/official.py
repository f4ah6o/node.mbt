"""Run selected, unmodified Node.js worker tests from an official source checkout."""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import shutil
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests" / "buffer"))
from run import run, classify

MANIFEST = json.loads(Path(__file__).with_name("upstream.json").read_text())
OFFICIAL = {name.removeprefix("parallel/"): digest
            for name, digest in MANIFEST["files"].items() if name.startswith("parallel/")}


def normalize(report):
    # node:test prints elapsed milliseconds next to each passing test and
    # in the summary. Keep the complete raw transcript in the evidence.
    text = re.sub(r"(?m)^(\s*✔ .+) \(\d+(?:\.\d+)?ms\)$", r"\1 (<time>ms)", report["stdout"])
    text = re.sub(r"(?m)^ℹ duration_ms \d+(?:\.\d+)?$", "ℹ duration_ms <time>", text)
    warnings = re.sub(r"(?m)^\(node:\d+\)(?= Warning: )", "(node:<pid>)", report["stderr"])
    return {**report, "stdout": text, "stderr": warnings}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, default=shutil.which("node"))
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--official", type=Path, required=True)
    parser.add_argument("--out", type=Path)
    opts = parser.parse_args()
    if not opts.node or not opts.node.is_file() or not opts.runtime.is_file():
        parser.error("set --node to Node v26.15.0 and --runtime to the standalone binary")
    node, runtime = opts.node.resolve(), opts.runtime.resolve()
    if node.samefile(runtime):
        parser.error("reference and candidate must be distinct executables")
    before = hashlib.sha256(runtime.read_bytes()).hexdigest()
    directory = opts.official.resolve() / "test" / "parallel"
    helpers = {}
    for name, digest in MANIFEST["files"].items():
        if name.startswith("parallel/"):
            continue
        path = directory.parent / name
        helpers[name] = path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == digest
    if not all(helpers.values()):
        parser.error("missing or modified test helpers: " + ", ".join(n for n in helpers if not helpers[n]))
    records = []
    with tempfile.TemporaryDirectory(prefix="node-mbt-worker-version-") as cwd:
        version = run(node, ["--version"], cwd)
        if version["exit"] != 0 or version["stdout"].strip() != "v26.15.0":
            parser.error("expected v26.15.0 reference")
    for name in OFFICIAL:
        path = directory / name
        if not path.is_file():
            row = {"name": path.name, "status": "NOT_RUN", "reason": "missing source"}
        elif hashlib.sha256(path.read_bytes()).hexdigest() != OFFICIAL[name]:
            row = {"name": path.name, "status": "NOT_RUN", "reason": "source hash mismatch"}
        else:
            with tempfile.TemporaryDirectory(prefix="node-mbt-worker-official-") as cwd:
                flags = MANIFEST.get("flags", {}).get("parallel/" + name, [])
                # Node tests can derive relative paths from process.cwd().
                # Put the verified sources below a fresh working directory
                # for each executable, preserving their original layout.
                work = Path(cwd) / "run"
                def exercise(binary):
                    for rel in [*helpers, "parallel/" + name]:
                        dest = work / "test" / rel
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(directory.parent / rel, dest)
                        if hashlib.sha256(dest.read_bytes()).hexdigest() != MANIFEST["files"][rel]:
                            raise ValueError("test source changed while copying: " + rel)
                    args = [*flags, work / "test" / "parallel" / name]
                    return run(binary, args, str(work), timeout=90)
                left = exercise(node)
                shutil.rmtree(work)
                right = exercise(runtime)
            row = dict(name=path.name, sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
                       status=classify(normalize(left), normalize(right)), reference=left, runtime=right)
        print(row["status"], path.name, flush=True)
        records.append(row)
    summary = Counter(item["status"] for item in records)
    print(dict(summary))
    unchanged = before == hashlib.sha256(runtime.read_bytes()).hexdigest()
    if opts.out:
        opts.out.parent.mkdir(parents=True, exist_ok=True)
        opts.out.write_text(json.dumps({
            "reference": version, "runtime_sha256": before, "runtime_unchanged": unchanged,
            "normalization": "Only node:test pass and summary durations and warning process IDs.",
            "helpers": helpers,
            "summary": summary, "results": records,
        }, ensure_ascii=False, indent=2) + "\n")
    return int(not unchanged or summary["PASS"] != len(records))


if __name__ == "__main__":
    raise SystemExit(main())
