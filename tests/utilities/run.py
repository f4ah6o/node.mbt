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
         "style", "system", "stack", "types", "runner", "mocks", "warnings", "run-events", "pattern", "limits",
         "transfer-signal", "weak-ref", "run-outcomes", "selection", "diagnostics", "filtering",
         "root-cleanup", "iterators", "tags", "tag-events", "log-events", "global-hooks", "queue-order",
         "array-order", "plan-order", "stack-owners", "report-factory", "report-compose", "source-maps",
         "readonly", "mock-modules", "inspect-width", "error-colors", "inspect-properties", "generated", "engine-errors", "url-context",
         "callables", "internal", "runner-todo", "runner-patterns", "runner-snapshots", "runner-syntax")
EXPECTED_EXIT = {"invalid-focus.cjs": 1}
CLI_FLAGS = {
    "runner-patterns.cjs": ("--expose-internals",),
    "runner-snapshots.cjs": ("--expose-internals",),
    "weak-ref.cjs": ("--expose-gc",),
    "test-punycode.js": ("--pending-deprecation",),
    "test-source-map-api.js": ("--enable-source-maps",),
    "test-source-map-invalid-url.js": ("--enable-source-maps",),
    "test-whatwg-url-custom-properties.js": ("--expose-internals",),
    "test-runner-source-maps-invalid-json.js": ("--enable-source-maps",),
    "mock-nm.js": ("--experimental-test-module-mocks",),
    "internal.cjs": ("--expose-internals", "--no-warnings"),
    "test-util-sleep.js": ("--expose-internals",),
    "test-util-emit-experimental-warning.js": ("--expose-internals",),
    "mock-nm-dual-pkg.js": ("--experimental-test-module-mocks",),
    "test-mock-module.ts": ("--experimental-test-module-mocks",),
    "source-maps.mjs": ("--enable-source-maps",),
    "mock-modules.cjs": ("--experimental-test-module-mocks",),
    "test-runner-module-mocking.js": ("--experimental-test-module-mocks", "--experimental-require-module"),
    "test-runner-log.mjs": ("--no-warnings",),
    "test-runner-filter-warning.js": ("--test-only",),
    "test-log.mjs": ("--test", "--test-isolation=none"),
    "global-checks.cjs": ("--test", "--test-isolation=none", "--test-forbid-only",
                          "--test-global-setup=" + str(HERE / "fixtures" / "global-hooks.mjs")),
    "forced-completion.cjs": ("--test-force-exit",),
    "invalid-focus.cjs": ("--test-forbid-only",),
    "queue-order-cli.cjs": ("--test", "--test-isolation=none", "--test-random-seed=1", "--test-shard=1/2"),
    **{name: ("--expose-internals",) for name in (
        "test-util-promisify.js", "test-util-debounce.js", "test-util-deprecate.js",
        "test-util-throttle.js", "test-runner-mock-timers.js", "test-mime-api.js",
        "test-runner-tag-filter-parser.mjs",
        "test-runner-seeded-generator.js",
    )},
    "test-tags.cjs": ("--test", "--test-isolation=none", "--test-skip-pattern=skip pattern",
                      "--experimental-test-tag-filter=local && http.* or İ*",
                      "--experimental-test-tag-filter=not SLOW"),
    "filtering.cjs": ("--test", "--test-isolation=none", "--test-name-pattern=^nested group$",
                      "--test-name-pattern=^solo$", "--test-skip-pattern=^omitted$"),
}
IPC_OFFICIAL = (
    "test-error-prepare-stack-trace",
    "test-runner-mock-dual-package",
    "test-runner-expect-error",
    "test-runner-expect-error-but-pass",
    "test-runner-module-mocking",
    "test-util-getcallsites",
    "test-util-getcallsites-sourcemap",
    "test-runner-test-rerun-failures",
    "test-runner-diagnostics-channel",
    "test-runner-mock-timers-with-timeout",
    "test-runner-no-isolation-filtering",
    "test-runner-no-isolation-hooks.mjs",
    "test-runner-root-duration",
    "test-runner-tags-inheritance.mjs",
    "test-runner-tags-validation.mjs",
    "test-runner-tags-experimental-warning.mjs",
    "test-runner-tag-filter-parser.mjs",
    "test-runner-tag-filter-cli.mjs",
    "test-runner-tags-events.mjs",
    "test-runner-log.mjs",
    "test-runner-cli-concurrency",
    "test-runner-cli-timeout",
    "test-runner-forbid-only",
    "test-runner-force-exit-failure",
    "test-runner-global-setup-teardown.mjs",
    "test-runner-reporters",
    "test-runner-run-global-hooks.mjs",
    "test-runner-cli-randomize",
    "test-runner-randomize-first-draw.mjs",
)
VECTORS = ("urltestdata.json", "urltestdata-javascript-only.json", "setters_tests.json")
OFFICIAL = (
    "test-source-map-api",
    "test-source-map-invalid-url",
    "test-module-setsourcemapssupport",
    "test-process-setsourcemapsenabled",
    "test-util-format",
    "test-util-promisify",
    "test-util-debounce",
    "test-util-deprecate",
    "test-util-deprecate-invalid-code",
    "test-util-inspect-getters-accessing-this",
    "test-util-inspect-long-running",
    "test-util-sleep",
    "test-util-emit-experimental-warning",
    "test-util-inspect-regexp",
    "test-util-inspect-url",
    "test-util-primordial-monkeypatching",
    "test-util-text-decoder",
    "test-whatwg-url-custom-href-side-effect",
    "test-whatwg-url-custom-inspect",
    "test-whatwg-url-custom-properties",
    "test-whatwg-url-custom-setters",
    "test-whatwg-url-custom-tostringtag",
    "test-whatwg-url-invalidthis",
    "test-whatwg-url-override-hostname",
    "test-whatwg-url-parse-fast-path",
    "test-whatwg-url-properties",
    "test-whatwg-url-searchparams-fast-path",
    "test-whatwg-url-searchparams-percent-scan",
    "test-whatwg-url-searchparams-sort-merge",
    "test-util-throttle",
    "test-util-parse-env",
    "test-util-exception-with-host-port",
    "test-util-inherits",
    "test-util-isDeepStrictEqual",
    "test-assert",
    "test-assert-async",
    "test-assert-checktag",
    "test-assert-class-destructuring",
    "test-assert-deep",
    "test-assert-deep-with-error",
    "test-assert-esm-cjs-message-verify",
    "test-assert-fail",
    "test-assert-first-line",
    "test-assert-if-error",
    "test-assert-class",
    "test-assert-typedarray-deepequal",
    "test-assert-partial-deep-equal",
    "test-abortsignal-cloneable",
    "test-diff",
    "test-runner-aftereach-runtime-skip",
    "test-runner-aliases",
    "test-runner-assert",
    "test-runner-custom-assertions",
    "test-runner-filter-warning",
    "test-runner-force-exit-flush",
    "test-runner-seeded-generator",
    "test-runner-get-test-context",
    "test-runner-mock-timers-date",
    "test-runner-mock-timers-scheduler",
    "test-runner-mock-timers",
    "test-runner-mocking",
    "test-runner-no-isolation-load-error",
    "test-runner-option-validation",
    "test-runner-option-precedence",
    "test-runner-source-maps-invalid-json",
    "test-runner-subtest-after-hook",
    "test-runner-test-filepath",
    "test-runner-test-fullname",
    "test-runner-test-id",
    "test-runner-wait-for",
    "test-util-getcallsites-preparestacktrace",
    "test-querystring",
    "test-querystring-escape",
    "test-querystring-escape-two-byte",
    "test-querystring-maxKeys-non-finite",
    "test-querystring-multichar-separator",
    "test-punycode",
    "test-url-domain-ascii-unicode",
    "test-url-pathtofileurl",
    "test-url-fileurltopath",
    "test-url-invalid-file-url-path-input",
    "test-url-format-invalid-input",
    "test-url-format-whatwg",
    "test-url-format",
    "test-url-parse-format",
    "test-url-parse-query",
    "test-url-relative",
    "test-url-revokeobjecturl",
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
    "test-mime-api",
    "test-whatwg-url-custom-global",
    "test-whatwg-url-custom-deepequal",
) + tuple("test-whatwg-url-custom-searchparams-" + name for name in (
    "append", "constructor", "delete", "entries", "foreach", "get", "getall", "has",
    "inspect", "keys", "set", "sort", "stringifier", "values"))


def run(executable, args, cwd, timeout=15):
    argv = [str(executable), *map(str, args)]
    env = {"PATH": "/nonexistent", "LC_ALL": "C.UTF-8", "NODE_TEST_DIR": cwd}
    try:
        p = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, timeout=timeout)
        return dict(argv=argv, exit=p.returncode, stdout=p.stdout.decode(), stderr=p.stderr.decode())
    except subprocess.TimeoutExpired as e:
        return dict(argv=argv, exit=None, stdout=(e.stdout or b"").decode(errors="replace"),
                    stderr=(e.stderr or b"").decode(errors="replace"))


def spec_output(output):
    """Omit only node:test elapsed times. Store the original output in the record."""
    if not re.search(r"^ℹ duration_ms [0-9.]+$", output, re.MULTILINE):
        return output
    output = re.sub(r"^(ℹ duration_ms )[0-9.]+$", r"\1<elapsed>", output, flags=re.MULTILINE)
    return re.sub(r"^( *[✔✖﹣⚠] .*) \([0-9.]+ms\)(?=(?: \(passed on attempt \d+\))?(?: # |$))",
                  r"\1 (<elapsed>ms)", output,
                  flags=re.MULTILINE)


def classify(ref, runtime, expected_exit=0):
    if ref["exit"] != expected_exit:
        return "REFERENCE_FAILURE"
    if runtime["exit"] is None:
        return "TIMEOUT"
    if runtime["exit"] < 0:
        return "CRASH"
    if runtime["exit"] != expected_exit:
        missing = ("not implemented", "bad option:", "No such built-in module")
        return "UNSUPPORTED" if any(msg in runtime["stderr"] for msg in missing) else "FAIL"
    if any("1..0 # Skipped:" in run["stdout"] for run in (ref, runtime)):
        return "SKIPPED"
    if (warning_output(ref["stderr"]) != warning_output(runtime["stderr"]) or
            spec_output(ref["stdout"]) != spec_output(runtime["stdout"])):
        return "DIFF"
    return "PASS"


def warning_output(output):
    """Only the process ID may vary in otherwise identical Node.js warnings."""
    prefix = r"^\(node:\d+\)(?= (?:\[[^\]\r\n]+\] )?(?:[A-Za-z][\w.]*?)?Warning:)"
    return re.sub(prefix, "(node:<pid>)", output, flags=re.MULTILINE)


def snapshot_roundtrip(node, runtime, cwd, *, multiline=False):
    """Compare bytes from independent writes, then read each other's output."""
    fixture = HERE / "fixtures" / "snapshots.cjs"
    # Exercise names containing literal newlines without stripping any
    # bytes from a multi-line spec report. Dot output is deterministic.
    flags = ["--test-reporter=dot"] if multiline else []
    params = ["multiline"] if multiline else []
    prefix = "multiline-" if multiline else ""
    originals = []
    for executable, name in ((node, "reference"), (runtime, "runtime")):
        folder = Path(cwd) / (prefix + name)
        folder.mkdir()
        path = folder / fixture.name
        shutil.copyfile(fixture, path)
        update = run(executable, [*flags, "--test-update-snapshots", path, *params], str(folder))
        update["files"] = {str(p.relative_to(folder)): p.read_bytes().hex() for p in folder.rglob("*.snap*")}
        originals.append((path, update))
    (ref_path, ref), (candidate_path, candidate) = originals
    status = classify(ref, candidate)
    if status == "PASS" and (set(ref["files"]) != {"snapshots.cjs.snapshot", "value.snap", "nested/more/raw.snap"} or
                             ref["files"] != candidate["files"]):
        status = "DIFF"
    common = dict(kind="differential", normalization="none" if multiline else "node:test spec reporter elapsed times",
                  sha256=hashlib.sha256(fixture.read_bytes()).hexdigest())
    yield dict(common, name=prefix + "snapshots-write", reference=ref, runtime=candidate, status=status)
    ref = run(node, [*flags, candidate_path, *params], cwd)
    candidate = run(runtime, [*flags, ref_path, *params], cwd)
    yield dict(common, name=prefix + "snapshots-read", reference=ref, runtime=candidate, status=classify(ref, candidate))


def rerun_roundtrip(node, runtime, cwd):
    """Use each CLI's own state, then exchange it for the next run."""
    fixture = HERE / "fixtures" / "rerun.cjs"
    program = HERE / "fixtures" / "rerun-program.cjs"
    history = [Path(cwd) / f"{name}-history.json" for name in ("node", "candidate")]
    for index, name in enumerate(("rerun-direct", "rerun-cli", "rerun-api")):
        runs, rows = [], []
        for executable, path in zip((node, runtime), history):
            flags = ["--test", "--test-isolation=none"] if index == 1 else []
            argv = ([program, path] if index == 2 else
                    [*flags, "--test-rerun-failures", path, fixture])
            result = run(executable, argv, cwd)
            runs.append(result)
            result["history"] = state = json.loads(path.read_text()) if path.exists() else []
            projected = []
            for attempt, run_items in enumerate(state):
                group = {}
                for key, item in run_items.items():
                    group[key] = {k: v for k, v in item.items() if k != "duration_ms"}
                    previous = item["passed_on_attempt"]
                    if previous != attempt and not item["children"]:
                        original = state[previous][key]
                        group[key]["duration_reused"] = original["duration_ms"] == item["duration_ms"]
                projected.append(group)
            rows.append(projected)
        status = classify(*runs)
        if status == "PASS" and (len(rows[0]) != index + 1 or rows[0] != rows[1]):
            status = "DIFF"
        yield dict(kind="differential", name=name, reference=runs[0], runtime=runs[1], status=status,
                   normalization="spec elapsed time and independent history durations, compare leaf reuse",
                   inputs={p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in (program, fixture)})
        history.reverse()


def junit_output(text):
    """Only timestamps and measured durations vary in these JUnit reports."""
    text = re.sub(r'(?<= time=")[0-9.]+(?=")', '<elapsed>', text)
    text = re.sub(r'(?<= timestamp=")[0-9:.TZ-]+(?=")', '<date>', text)
    return re.sub(r'(?<=<!-- duration_ms )[0-9.]+(?= -->)', '<elapsed>', text)


def reporter_roundtrip(node, runtime, cwd):
    """Exercise the CLI's multiple outputs and arbitrary CJS/ESM reporter modules."""
    directory = HERE / "fixtures"
    fixture = directory / "test-events.cjs"
    cases = (
        ("dual", [("spec", "summary.txt"), ("junit", "results.xml")]),
        ("multiple", [("spec", "summary.txt"), ("dot", "stderr"), ("junit", "results.xml")]),
        ("custom", [((directory / "count-events.cjs").as_uri(), "stdout"),
                    ((directory / "test-results.mjs").as_uri(), "stderr")]),
    )
    for name, reporters in cases:
        rows = []
        for executable in (node, runtime):
            with tempfile.TemporaryDirectory(dir=cwd) as working:
                flags = ["--test", "--test-isolation=none"]
                for reporter, destination in reporters:
                    flags.extend(["--test-reporter", reporter, "--test-reporter-destination", destination])
                result = run(executable, [*flags, fixture], working)
                result["files"] = {path.name: path.read_text() for path in Path(working).iterdir()
                                   if path.is_file()}
                rows.append(result)
        ref, candidate = rows
        status = classify(ref, candidate)
        expected = {dest for _, dest in reporters if dest not in ("stdout", "stderr")}
        if status == "PASS":
            if set(ref["files"]) != expected or set(candidate["files"]) != expected:
                status = "DIFF"
            else:
                for path in expected:
                    normalize = junit_output if path.endswith(".xml") else spec_output
                    if normalize(ref["files"][path]) != normalize(candidate["files"][path]):
                        status = "DIFF"
        record = dict(kind="differential", name="reporters-" + name, reference=ref, runtime=candidate,
                      status=status, sha256=hashlib.sha256(fixture.read_bytes()).hexdigest())
        if expected:
            record["normalization"] = "node:test elapsed times and JUnit suite timestamps"
        if warning_output(ref["stderr"]) != ref["stderr"]:
            record["normalization"] = record.get("normalization", "") + ", process IDs in warnings"
        yield record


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
    tests.extend(("differential", HERE / name) for name in ("import.mjs", "reporters.mjs", "source-maps.mjs"))
    tests.append(("differential", HERE / "fixtures" / "test-tags.cjs"))
    tests.append(("differential", HERE / "fixtures" / "test-log.mjs"))
    tests.extend(("differential", HERE / "fixtures" / name) for name in (
        "global-checks.cjs", "forced-completion.cjs", "invalid-focus.cjs", "queue-order-cli.cjs"))
    if args.ipc:
        tests.extend(("differential", HERE / name) for name in (
            "run-ipc.cjs", "runner-live.cjs", "runner-files.cjs", "runner-selection.cjs",
            "runner-abort.cjs", "runner-env.cjs", "runner-interrupt.cjs", "runner-activity.cjs"))
    if args.official:
        directory = args.official.resolve() / "test" / "parallel"
        tests.extend(("official", directory / (name if name.endswith(".mjs") else name + ".js"))
                     for name in OFFICIAL + (IPC_OFFICIAL if args.ipc else ()))
        tests.extend(("official-fixtures", directory.parent / "fixtures" / name) for name in (
            "test-runner/mock-nm.js", "test-runner/mock-nm-dual-pkg.js",
            "typescript/ts/test-mock-module.ts", "typescript/ts/test-union-types.ts"))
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
        roundtrips = [*snapshot_roundtrip(node, runtime, cwd), *snapshot_roundtrip(node, runtime, cwd, multiline=True),
                      *reporter_roundtrip(node, runtime, cwd),
                      *rerun_roundtrip(node, runtime, cwd)]
        for record in roundtrips:
            results.append(record)
            print(record["status"], "utilities/" + record["name"])
        for kind, path in tests:
            record = dict(kind=kind, name=path.name)
            if not path.is_file():
                record.update(status="NOT_RUN", reason="missing file")
            else:
                vector_driver = "pattern-vectors.cjs" if path.name == "urlpatterntestdata.json" else "url-vectors.cjs"
                argv = ([HERE / vector_driver, path] if kind == "url-inputs" else
                        [*CLI_FLAGS.get(path.name, ()), path])
                timeout = 90 if (args.ipc and kind == "official" or path.suffix == ".ts") else 15
                ref = run(node, argv, cwd, timeout)
                result = run(runtime, argv, cwd, timeout)
                expected_exit = EXPECTED_EXIT.get(path.name, 0) if kind == "differential" else 0
                record.update(reference=ref, runtime=result, status=classify(ref, result, expected_exit),
                              expected_exit=expected_exit,
                              sha256=hashlib.sha256(path.read_bytes()).hexdigest())
                adjustments = []
                if spec_output(ref["stdout"]) != ref["stdout"]:
                    adjustments.append("node:test spec reporter elapsed times")
                if warning_output(ref["stderr"]) != ref["stderr"]:
                    adjustments.append("process IDs in warnings")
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
                   for kind in ("differential", "official", "official-fixtures", "url-inputs")}
        data = dict(node=version, engine=engine, binary_sha256=hashlib.sha256(runtime.read_bytes()).hexdigest(),
                    summary=summary, results=results)
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return int(any(record["status"] != "PASS" for record in results))


if __name__ == "__main__":
    raise SystemExit(main())
