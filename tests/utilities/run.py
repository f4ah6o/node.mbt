"""Compare standard utility modules on Node.js v26.15.0 and the standalone CLI."""

import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CASES = ("util", "args", "assert", "query", "url", "search", "fileurl", "legacy", "metadata",
         "style", "system", "stack", "types")
VECTORS = ("urltestdata.json", "urltestdata-javascript-only.json", "setters_tests.json")
OFFICIAL = (
    "test-util-format",
    "test-util-promisify",
    "test-util-inherits",
    "test-util-isDeepStrictEqual",
    "test-assert",
    "test-assert-async",
    "test-querystring",
    "test-querystring-escape",
    "test-querystring-escape-two-byte",
    "test-querystring-maxKeys-non-finite",
    "test-querystring-multichar-separator",
    "test-url-pathtofileurl",
    "test-url-urltooptions",
    "test-whatwg-url-custom-parsing",
    "test-whatwg-url-custom-searchparams",
)


def run(executable, args, cwd):
    argv = [str(executable), *map(str, args)]
    env = {"PATH": "/nonexistent", "LC_ALL": "C.UTF-8", "NODE_TEST_DIR": cwd}
    try:
        p = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, timeout=15)
        return dict(argv=argv, exit=p.returncode, stdout=p.stdout.decode(), stderr=p.stderr.decode())
    except subprocess.TimeoutExpired as e:
        return dict(argv=argv, exit=None, stdout=(e.stdout or b"").decode(errors="replace"),
                    stderr=(e.stderr or b"").decode(errors="replace"))


def classify(ref, runtime):
    if ref["exit"] != 0:
        return "REFERENCE_FAILURE"
    if runtime["exit"] is None:
        return "TIMEOUT"
    if runtime["exit"] < 0:
        return "CRASH"
    if runtime["exit"] != 0:
        return "UNSUPPORTED" if "not implemented" in runtime["stderr"] else "FAIL"
    if any("1..0 # Skipped:" in run["stdout"] for run in (ref, runtime)):
        return "SKIPPED"
    if any(ref[key] != runtime[key] for key in ("stdout", "stderr")):
        return "DIFF"
    return "PASS"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--node", type=Path, default=os.getenv("NODE_REFERENCE") or shutil.which("node"))
    parser.add_argument("--official", type=Path, help="Node.js v26.15.0 source tree")
    parser.add_argument("--vectors", type=Path, help="use WPT URL inputs from Node v26.15.0 source tree")
    parser.add_argument("--out", type=Path, help="record commands and exact outputs as JSON")
    args = parser.parse_args()
    if not args.node or not args.node.is_file() or not args.runtime.is_file():
        parser.error("specify --node and --runtime executables")
    node, runtime = args.node.resolve(), args.runtime.resolve()
    tests = [("differential", HERE / (name + ".cjs")) for name in CASES]
    tests.append(("differential", HERE / "import.mjs"))
    if args.official:
        directory = args.official.resolve() / "test" / "parallel"
        tests.extend(("official", directory / (name + ".js")) for name in OFFICIAL)
    if args.vectors:
        fixtures = args.vectors.resolve() / "test" / "fixtures" / "wpt" / "url" / "resources"
        tests.extend(("url-inputs", fixtures / name) for name in VECTORS)
    results = []
    with tempfile.TemporaryDirectory(prefix="node-mbt-utilities-") as cwd:
        version = run(node, ["--version"], cwd)
        if version["exit"] or version["stdout"].strip() != "v26.15.0":
            parser.error("reference must be Node.js v26.15.0")
        engine = run(runtime, ["-p", "JSON.stringify(process.versions)"], cwd)
        for kind, path in tests:
            record = dict(kind=kind, name=path.name)
            if not path.is_file():
                record.update(status="NOT_RUN", reason="missing file")
            else:
                argv = [HERE / "url-vectors.cjs", path] if kind == "url-inputs" else [path]
                ref = run(node, argv, cwd)
                result = run(runtime, argv, cwd)
                record.update(reference=ref, runtime=result, status=classify(ref, result),
                              sha256=hashlib.sha256(path.read_bytes()).hexdigest())
                if kind == "url-inputs" and ref["exit"] == 0:
                    actual = result["stdout"].splitlines()
                    expected = ref["stdout"].splitlines()
                    record["inputs"] = len(expected)
                    record["mismatches"] = [n for n, line in enumerate(expected)
                                            if n >= len(actual) or line != actual[n]]
            results.append(record)
            print(record["status"], "utilities/" + path.name)
    if args.out:
        summary = {kind: dict(Counter(row["status"] for row in results if row["kind"] == kind))
                   for kind in ("differential", "official", "url-inputs")}
        data = dict(node=version, engine=engine, binary_sha256=hashlib.sha256(runtime.read_bytes()).hexdigest(),
                    summary=summary, results=results)
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return int(any(record["status"] != "PASS" for record in results))


if __name__ == "__main__":
    raise SystemExit(main())
