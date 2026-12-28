"""Inspect genuine JSON trace files from separate standalone CLI processes."""

from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent / "traces"
CASES = {
    "api": (),
    "cli": ("--trace-events-enabled",),
    "cli-custom": ("--trace-events-enabled", "--trace-event-categories=node.console,alpha,alpha"),
    "cli-pattern": ("--trace-event-file-pattern", "app.${pid}.${rotation}.${unknown}.json"),
    "worker": (),
    "console": ("--trace-event-categories", "node.console"),
    "files": (),
    "whole": (),
    "async": (),
    "warnings": ("--no-warnings",),
    "flush": (),
    "engine": ("--expose-gc", "--trace-event-categories=quickjs.gc,node.mbt.perf"),
}
POLICY = (
    "Validate main pid/tid, timestamp units and metadata. Compare controlled phases, "
    "names, categories and results (file descriptors vary and paths are private), "
    "and verify linked IDs per process. Runtime startup, internal async resources "
    "and metadata vary by engine. Preserve raw file hashes and selected records. "
    "Normalize console.time elapsed units only. quickjs.gc and node.mbt.perf are "
    "candidate-only measurements, excluded from the Node.js compatibility count."
)


def check(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def validate(data, variant, pid, candidate):
    entries = data["traceEvents"]
    check(any(t["name"] == "thread_name" and t["cat"] == "__metadata"
              and t["pid"] == pid and t["tid"] == pid
              and t["args"].get("name") == "JavaScriptMainThread" for t in entries),
          "missing main thread metadata")
    check(any(t["name"] == "version" and t["cat"] == "__metadata"
              and t["args"].get("node") == "26.15.0" for t in entries),
          "unexpected Node.js version")
    selected = [t for t in entries if t["cat"] != "__metadata"]
    if variant == "cli":
        # The label on the internal V8 platform is intentionally engine-specific.
        selected = []
    elif variant == "async":
        selected = [t for t in selected if t["name"].removesuffix("_CALLBACK") in
                    ("trace-fixture", "Timeout")]
    for row in selected:
        check(row["pid"] == pid == row["tid"], "operation not recorded on the main thread")
        check(all(isinstance(row[k], int) and row[k] >= 0 for k in ("ts", "tts", "dur", "tdur")),
              "malformed time fields")
    names = [(t["cat"], t["name"], t["ph"]) for t in selected]
    if variant == "console":
        check([t["args"].get("data") for t in selected] == [1, 2, 0, None, None, None],
              "counter changes missing")
        check([t["ph"] for t in selected] == list("CCCbne"), "missing console phases")
    elif variant == "async":
        for resource in ("trace-fixture", "Timeout"):
            events = [t for t in selected if t["name"].removesuffix("_CALLBACK") == resource]
            check([e["ph"] for e in events] == list("bBEe"), "missing " + resource + " lifetime")
            check(len({e["id"] for e in events}) == 1, "broken " + resource + " association")
        timer = next(t for t in selected if t["name"] == "Timeout" and t["ph"] == "b")
        parent = next(t for t in selected if t["name"] == "trace-fixture")
        check(int(parent["id"], 16) == timer["args"]["data"]["triggerAsyncId"], "invalid trigger")
    elif variant == "whole":
        expected = ["write", "read", "write", "read", "read", "write"]
        check(names == [("node,node.fs,node.fs.async", op, phase)
                        for op in expected for phase in ("b", "e")],
              "missing, split or reordered whole-file operation")
        for begin, end in zip(selected[::2], selected[1::2]):
            check(begin["id"] == end["id"] and begin["args"] == end["args"] == {},
                  "unpaired whole-file operation or unexpected arguments")
    elif variant == "files":
        pairs = selected[9:]
        check(len(selected) == 21 and [row["ph"] for row in selected[:9]] == list("BEBEBEXXX"),
              "wrong number of sync/async file events")
        for begin, end in zip(pairs[::2], pairs[1::2]):
            check(begin["ph"] == "b" and end["ph"] == "e" and begin["id"] == end["id"]
                  and begin["name"] == end["name"], "unmatched async operation")
        results = [row["args"]["result"] for row in pairs[1::2]]
        check(results[0] >= 0 and results[1:] == [6, 0, -2, 0, 0], "wrong byte count or errno")
        if candidate:
            check(not any("path" in row["args"] for row in selected), "leaked file name")
    elif variant == "flush":
        check(len(selected) == 1002 and all(
            row == ("node,node.fs,node.fs.sync", "fs.sync.stat", "BE"[index % 2])
            for index, row in enumerate(names)
        ), "buffered or exit-handler events lost")
        names = [("fs.sync.stat", len(selected))]
        selected = selected[:2] + selected[-2:]
    elif variant == "engine" and candidate:
        check([(r["name"], r["args"]["type"]) for r in selected if r["cat"] == "node.mbt.perf"]
              == [("start", "mark"), ("task", "function"), ("elapsed", "measure")],
              "missing measured performance data")
        check(any(t["cat"] == "quickjs.gc" and t["name"] == "JS_RunGC" and t["dur"] > 0
                  for t in selected), "missing QuickJS GC measurement")
        check("private-fixture" not in json.dumps(selected), "leaked performance detail")
    else:
        check(not selected, "category filter unexpectedly emitted events")
    return {
        "counts": dict(Counter(t["cat"] for t in entries)),
        "sequence": names,
        "sample": [{**t, "args": {key: value for key, value in t["args"].items()
                                   if key != "path"}} for t in selected],
    }


def invoke(binary, source, variant, candidate):
    command = [str(binary), *CASES[variant], str(source)]
    with tempfile.TemporaryDirectory(prefix="node-mbt-traces-") as directory:
        cwd = Path(directory)
        env = {"PATH": "/nonexistent", "LANG": "C.UTF-8", "TZ": "UTC", "TMPDIR": directory}
        proc = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        run = {"argv": command, "cwd": directory, "pid": proc.pid}
        try:
            out, err = proc.communicate(timeout=20)
        except subprocess.TimeoutExpired:
            proc.kill()
            out, err = proc.communicate()
            run["problem"] = "TIMEOUT"
        run.update(exit=proc.returncode, stdout=out, stderr=err)
        run["effects"] = {str(p.relative_to(cwd)): {"bytes": p.stat().st_size, "sha256": digest(p)}
                          for p in cwd.rglob("*") if p.is_file() and not p.is_symlink()}
        if "problem" in run:
            return run
        try:
            check(proc.returncode == (7 if variant == "flush" else 0), "unexpected exit")
            if variant == "worker":
                check(not run["effects"], "worker unexpectedly wrote a file")
                check("ERR_TRACE_EVENTS_UNAVAILABLE" in out, "worker did not report unavailable")
                return run
            expected = "app." + str(proc.pid) + ".1.${unknown}.json" if variant == "cli-pattern" \
                else "node_trace.1.log"
            check(list(run["effects"]) == [expected], "wrong trace path or unexpected output")
            data = json.loads((cwd / expected).read_text())
            run["trace"] = validate(data, variant, proc.pid, candidate)
        except (KeyError, TypeError, ValueError, StopIteration, IndexError) as exc:
            run["problem"] = type(exc).__name__ + " " + str(exc)
        return run


def comparable(record, variant):
    stdout = record["stdout"]
    if variant == "console":
        stdout = re.sub(r"(?<=: )[0-9.]+(?:ms|s)(?= |$)", "<duration>", stdout, flags=re.M)
    return stdout, record["stderr"], record["exit"], record.get("trace", {}).get("sequence")


def trace_cases(node, runtime):
    for variant in CASES:
        source = HERE / (variant.split("-")[0] + ".cjs")
        candidate_only = variant == "engine"
        row = {"name": "trace_events/" + variant, "input": source.read_text(),
               "sha256": digest(source), "kind": "extension" if candidate_only else "differential"}
        if not candidate_only:
            row["reference"] = invoke(node, source, variant, False)
        row["candidate"] = invoke(runtime, source, variant, True)
        if "problem" in row.get("reference", {}):
            row["status"] = "REFERENCE_FAILED"
        elif "problem" in row["candidate"]:
            row["status"] = "FAIL"
        elif not candidate_only and comparable(row["reference"], variant) != comparable(row["candidate"], variant):
            row["status"] = "DIFF"
        else:
            row["status"] = "PASS"
        yield row
