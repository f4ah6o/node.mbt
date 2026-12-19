"""Run selected, unmodified Node.js worker tests from an official source checkout."""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests" / "buffer"))
from run import run, classify

OFFICIAL = (
    "message-channel",
    "message-event",
    "message-port",
    "message-port-close-while-receiving",
    "message-port-constructor",
    "message-port-receive-message",
    "message-port-transfer-closed",
    "message-port-transfer-duplicate",
    "message-port-transfer-self",
    "broadcastchannel",
    "process-env-shared",
    "messaging-errors-handler",
    "messaging-errors-invalid",
    "messaging-errors-timeout",
    "error-primitive",
    "nested-uncaught",
    "hasref",
    "cjs-workerdata",
    "mjs-workerdata",
)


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
    directory = opts.official.resolve() / "test" / "parallel"
    records = []
    with tempfile.TemporaryDirectory(prefix="node-mbt-worker-version-") as cwd:
        version = run(node, ["--version"], cwd)
        if version["exit"] != 0 or version["stdout"].strip() != "v26.15.0":
            parser.error("expected v26.15.0 reference")
    for name in OFFICIAL:
        path = directory / ("test-worker-" + name + ".js")
        if not path.is_file():
            row = {"name": path.name, "status": "NOT_RUN", "reason": "missing source"}
        else:
            with tempfile.TemporaryDirectory(prefix="node-mbt-worker-official-") as cwd:
                left = run(node, [path], cwd, timeout=15)
                right = run(runtime, [path], cwd, timeout=15)
            row = dict(name=path.name, sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
                       status=classify(left, right), reference=left, runtime=right)
        print(row["status"], path.name, flush=True)
        records.append(row)
    summary = Counter(item["status"] for item in records)
    print(dict(summary))
    if opts.out:
        opts.out.parent.mkdir(parents=True, exist_ok=True)
        opts.out.write_text(json.dumps({
            "reference": version, "runtime_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
            "summary": summary, "results": records,
        }, ensure_ascii=False, indent=2) + "\n")
    return int(summary["PASS"] != len(records))


if __name__ == "__main__":
    raise SystemExit(main())
