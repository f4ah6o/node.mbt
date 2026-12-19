"""Compare standard utility modules on Node.js v26.15.0 and the standalone CLI."""

import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CASES = ("util", "args", "assert", "query", "url", "search", "fileurl", "legacy", "metadata",
         "style", "system", "stack", "types", "runner", "mocks", "warnings", "run-events", "pattern", "limits")
VECTORS = ("urltestdata.json", "urltestdata-javascript-only.json", "setters_tests.json")
OFFICIAL = (
    "test-util-format",
    "test-util-promisify",
    "test-util-debounce",
    "test-util-throttle",
    "test-util-inherits",
    "test-util-isDeepStrictEqual",
    "test-assert",
    "test-assert-async",
    "test-diff",
    "test-runner-aftereach-runtime-skip",
    "test-runner-aliases",
    "test-runner-assert",
    "test-runner-custom-assertions",
    "test-runner-get-test-context",
    "test-runner-mock-timers-date",
    "test-runner-mock-timers-scheduler",
    "test-runner-mock-timers",
    "test-runner-mocking",
    "test-runner-subtest-after-hook",
    "test-runner-test-filepath",
    "test-runner-test-fullname",
    "test-runner-wait-for",
    "test-util-getcallsites-preparestacktrace",
    "test-querystring",
    "test-querystring-escape",
    "test-querystring-escape-two-byte",
    "test-querystring-maxKeys-non-finite",
    "test-querystring-multichar-separator",
    "test-url-pathtofileurl",
    "test-url-urltooptions",
    "test-urlpattern",
    "test-urlpattern-invalidthis",
    "test-urlpattern-types",
    "test-whatwg-url-custom-parsing",
    "test-whatwg-url-custom-searchparams",
    "test-util-isPartialDeepStrictEqual",
    "test-util-types-exists",
    "test-util-styletext",
    "test-util-styletext-hex",
    "test-util-stripvtcontrolcharacters",
    "test-mime-whatwg",
    "test-whatwg-url-custom-global",
    "test-whatwg-url-custom-deepequal",
) + tuple("test-whatwg-url-custom-searchparams-" + name for name in (
    "append", "constructor", "delete", "entries", "foreach", "get", "getall", "has",
    "inspect", "keys", "set", "sort", "stringifier", "values"))


def run(executable, args, cwd):
    argv = [str(executable), *map(str, args)]
    env = {"PATH": "/nonexistent", "LC_ALL": "C.UTF-8", "NODE_TEST_DIR": cwd}
    try:
        p = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, timeout=15)
        return dict(argv=argv, exit=p.returncode, stdout=p.stdout.decode(), stderr=p.stderr.decode())
    except subprocess.TimeoutExpired as e:
        return dict(argv=argv, exit=None, stdout=(e.stdout or b"").decode(errors="replace"),
                    stderr=(e.stderr or b"").decode(errors="replace"))


def spec_output(output):
    """Omit only node:test elapsed times. Store the original output in the record."""
    if not re.search(r"^ℹ duration_ms [0-9.]+$", output, re.MULTILINE):
        return output
    output = re.sub(r"^(ℹ duration_ms )[0-9.]+$", r"\1<elapsed>", output, flags=re.MULTILINE)
    return re.sub(r"^( *[✔✖﹣⚠] .*) \([0-9.]+ms\)(?= # |$)", r"\1 (<elapsed>ms)", output,
                  flags=re.MULTILINE)


def classify(ref, runtime):
    if ref["exit"] != 0:
        return "REFERENCE_FAILURE"
    if runtime["exit"] is None:
        return "TIMEOUT"
    if runtime["exit"] < 0:
        return "CRASH"
    if runtime["exit"] != 0:
        missing = ("not implemented", "bad option:", "No such built-in module")
        return "UNSUPPORTED" if any(msg in runtime["stderr"] for msg in missing) else "FAIL"
    if any("1..0 # Skipped:" in run["stdout"] for run in (ref, runtime)):
        return "SKIPPED"
    if (warning_output(ref["stderr"]) != warning_output(runtime["stderr"]) or
            spec_output(ref["stdout"]) != spec_output(runtime["stdout"])):
        return "DIFF"
    return "PASS"


def warning_output(output):
    """Only a process ID may vary in a coded Node.js deprecation warning."""
    return re.sub(r"^\(node:\d+\)(?= \[DEP\d+\] DeprecationWarning:)", "(node:<pid>)", output,
                  flags=re.MULTILINE)


def snapshot_roundtrip(node, runtime, cwd):
    """Compare bytes from independent writes, then read each other's output."""
    fixture = HERE / "fixtures" / "snapshots.cjs"
    originals = []
    for executable, name in ((node, "reference"), (runtime, "runtime")):
        folder = Path(cwd) / name
        folder.mkdir()
        path = folder / fixture.name
        shutil.copyfile(fixture, path)
        update = run(executable, ["--test-update-snapshots", path], str(folder))
        update["files"] = {p.name: p.read_bytes().hex() for p in folder.glob("*.snap*")}
        originals.append((path, update))
    (ref_path, ref), (candidate_path, candidate) = originals
    status = classify(ref, candidate)
    if status == "PASS" and (len(ref["files"]) != 2 or ref["files"] != candidate["files"]):
        status = "DIFF"
    common = dict(kind="differential", normalization="node:test spec reporter elapsed times",
                  sha256=hashlib.sha256(fixture.read_bytes()).hexdigest())
    yield dict(common, name="snapshots-write", reference=ref, runtime=candidate, status=status)
    ref = run(node, [candidate_path], cwd)
    candidate = run(runtime, [ref_path], cwd)
    yield dict(common, name="snapshots-read", reference=ref, runtime=candidate, status=classify(ref, candidate))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--node", type=Path, default=os.getenv("NODE_REFERENCE") or shutil.which("node"))
    parser.add_argument("--official", type=Path, help="Node.js v26.15.0 source tree")
    parser.add_argument("--vectors", type=Path, help="use WPT URL inputs from Node v26.15.0 source tree")
    parser.add_argument("--ipc", action="store_true", help="include process-isolated node:test (requires child IPC)")
    parser.add_argument("--out", type=Path, help="record commands and exact outputs as JSON")
    args = parser.parse_args()
    if not args.node or not args.node.is_file() or not args.runtime.is_file():
        parser.error("specify --node and --runtime executables")
    node, runtime = args.node.resolve(), args.runtime.resolve()
    tests = [("differential", HERE / (name + ".cjs")) for name in CASES]
    tests.extend(("differential", HERE / name) for name in ("import.mjs", "reporters.mjs"))
    if args.ipc:
        tests.append(("differential", HERE / "run-ipc.cjs"))
    if args.official:
        directory = args.official.resolve() / "test" / "parallel"
        tests.extend(("official", directory / (name + ".js")) for name in OFFICIAL)
    if args.vectors:
        fixtures = args.vectors.resolve() / "test" / "fixtures" / "wpt"
        tests.extend(("url-inputs", fixtures / "url" / "resources" / name) for name in VECTORS)
        tests.append(("url-inputs", fixtures / "urlpattern" / "resources" / "urlpatterntestdata.json"))
    results = []
    with tempfile.TemporaryDirectory(prefix="node-mbt-utilities-") as cwd:
        version = run(node, ["--version"], cwd)
        if version["exit"] or version["stdout"].strip() != "v26.15.0":
            parser.error("reference must be Node.js v26.15.0")
        engine = run(runtime, ["-p", "JSON.stringify(process.versions)"], cwd)
        for record in snapshot_roundtrip(node, runtime, cwd):
            results.append(record)
            print(record["status"], "utilities/" + record["name"])
        for kind, path in tests:
            record = dict(kind=kind, name=path.name)
            if not path.is_file():
                record.update(status="NOT_RUN", reason="missing file")
            else:
                vector_driver = "pattern-vectors.cjs" if path.name == "urlpatterntestdata.json" else "url-vectors.cjs"
                argv = [HERE / vector_driver, path] if kind == "url-inputs" else [path]
                ref = run(node, argv, cwd)
                result = run(runtime, argv, cwd)
                record.update(reference=ref, runtime=result, status=classify(ref, result),
                              sha256=hashlib.sha256(path.read_bytes()).hexdigest())
                adjustments = []
                if spec_output(ref["stdout"]) != ref["stdout"]:
                    adjustments.append("node:test spec reporter elapsed times")
                if warning_output(ref["stderr"]) != ref["stderr"]:
                    adjustments.append("process IDs in deprecation warnings")
                if adjustments:
                    record["normalization"] = ", ".join(adjustments)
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
