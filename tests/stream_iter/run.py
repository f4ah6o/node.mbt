"""Run the stream/iter public API checks in two independent CLI processes."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "stream"))
from run import fixture_run, run  # noqa: E402

# Excludes the seven codec cases exercised in the zlib integration suite.
CASES = """
broadcast-backpressure broadcast-basic broadcast-coverage broadcast-from
broadcast-waiter-cleanup consumers-bytes consumers-merge consumers-tap consumers-text
cross-realm duplex factory-signal from-async from-coverage from-sync
from-writable-cache-options from-writable-lifecycle iterator-result namespace
pipeto-edge pipeto-signal pipeto-writev pipeto property-access pull-async pull-sync
push-backpressure push-basic push-writer readable-interop reason-propagation
resizable-buffers share-async share-coverage share-from share-sync sharedarraybuffer
to-readable transform-output validation webidl writable-from writable-interop writer-reentrancy
""".split()
CHILD = {"disabled", "readable-interop-disabled"}
ESM = {"consumers-dump"}


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def observation(row):
    stderr = re.sub(r"(?m)^\(node:\d+\)(?= ExperimentalWarning: )",
                    "(node:<pid>)", row["stderr"])
    return row["code"], row["stdout"], stderr, row["files"]


def compare(exe, fixture, official):
    args = [] if fixture.stem.endswith("-disabled") else ["--experimental-stream-iter"]
    if fixture.name in ("test-stream-iter-broadcast-waiter-cleanup.js",
                        "test-stream-iter-consumers-dump.mjs"):
        args.append("--expose-gc")
    return fixture_run(exe, fixture, official, "", args)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, required=True)
    parser.add_argument("--runtime", type=Path, required=True)
    parser.add_argument("--node-source", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--only", nargs="+", choices=sorted(CASES + list(CHILD | ESM)))
    args = parser.parse_args()
    node = args.node.resolve()
    runtime = args.runtime.resolve()
    if node.samefile(runtime):
        parser.error("Use separate reference and candidate executables")
    version = run([node, "--version"], HERE)
    if version["stdout"].strip() != "v26.15.0":
        parser.error("Node v26.15.0 is required")
    tests = []
    report = {"node": version, "node_sha256": sha(node), "runtime": str(runtime),
              "runtime_sha256": sha(runtime), "tests": tests,
              "normalization": "Only the PID in ExperimentalWarning lines on stderr."}
    scripts = [] if args.only else [
        (fixture, False) for fixture in sorted(HERE.glob("*.*js"))
    ]
    if args.node_source:
        root = args.node_source.resolve() / "test/parallel"
        for case in args.only or CASES:
            suffix = ".mjs" if case in ESM else ".js"
            scripts.append((root / ("test-stream-iter-" + case + suffix), True))
    if not scripts or len(set(scripts)) != len(scripts):
        parser.error("Empty or repeated selection. Use --node-source for upstream tests.")
    for fixture, official in scripts:
        reference = compare(node, fixture, official)
        got = compare(runtime, fixture, official)
        if reference["status"] != "PASS":
            status = "REFERENCE_" + reference["status"]
        elif got["status"] != "PASS":
            status = got["status"]
        elif observation(reference) != observation(got):
            status = "DIFF"
        else:
            status = "PASS"
        tests.append({"name": fixture.name, "official": official, "status": status,
                      "sha256": sha(fixture), "reference": reference, "runtime": got})
        print(status, fixture.name, flush=True)
        if status != "PASS":
            sample = reference if status.startswith("REFERENCE") else got
            print(sample["stdout"][:160], sample["stderr"][:550], flush=True)
    report["runtime_sha256_after"] = sha(runtime)
    changed = report["runtime_sha256"] != report["runtime_sha256_after"]
    if changed:
        print("Runtime changed during comparison", file=sys.stderr)
    if args.out:
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    return int(changed or any(item["status"] != "PASS" for item in tests))


if __name__ == "__main__":
    sys.exit(main())
