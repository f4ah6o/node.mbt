"""Exercise an unmodified Undici HTTP cache and cross-runtime SQLite files."""

import argparse
from collections import Counter
from contextlib import closing
import hashlib
import json
from pathlib import Path
import runpy
import shutil
import sqlite3
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
RUN = runpy.run_path(str(HERE.parent / "http2" / "run.py"))
PHASES = ("write", "refresh", "verify")


def snapshot(cwd):
    """Read only stable variant metadata and the observed compressed lengths."""
    url = (cwd / "cache.db").as_uri() + "?mode=ro"
    with closing(sqlite3.connect(url, uri=True)) as db:
        check = db.execute("PRAGMA quick_check").fetchall()
        cursor = db.execute("""
            SELECT url, method, statusCode, statusMessage, etag, vary, compressed,
                   typeof(body) AS storage, length(body) AS size
              FROM cacheInterceptorV5 ORDER BY etag
        """)
        names = [column[0] for column in cursor.description]
        return {"ok": check == [("ok",)], "rows": [dict(zip(names, row)) for row in cursor]}


def logical(snapshot):
    # Meaningful across Zstandard versions. Every decompressed byte is also
    # checked by the application after both same- and cross-runtime restarts.
    return [{k: v for k, v in row.items() if k != "size"} for row in snapshot["rows"]]


def chain(modules, binaries):
    with tempfile.TemporaryDirectory(prefix="node-mbt-http-cache-") as temp:
        cwd = Path(temp).resolve()
        (cwd / "node_modules").symlink_to(modules, target_is_directory=True)
        shutil.copyfile(HERE / "cache.cjs", cwd / "cache.cjs")
        shutil.copyfile(HERE.parent / "http2/duplex.cjs", cwd / "duplex.cjs")
        history = []
        for phase, binary in zip(PHASES, binaries):
            result = RUN["run"]([binary, "cache.cjs", phase], cwd)
            step = {"phase": phase, "application": result}
            history.append(step)
            if result["exit"] != 0:
                break
            try:
                step["database"] = snapshot(cwd)
            except sqlite3.Error as problem:
                step["database_error"] = str(problem)
                break
        return history


def classify(reference, candidate):
    for expected, actual in zip(reference, candidate):
        status = RUN["classify"]({"application": expected["application"]},
                                 {"application": actual["application"]})
        if status != "PASS":
            return status
        for step in (expected, actual):
            db = step.get("database")
            if not db or not db["ok"] or len(db["rows"]) != 2:
                return "FAIL"
            if not all(row["compressed"] == "zstd" and row["storage"] == "blob"
                       and 0 < row["size"] < 65537 for row in db["rows"]):
                return "FAIL"
        if logical(expected["database"]) != logical(actual["database"]):
            return "DIFF"
    return "PASS" if len(reference) == len(candidate) == len(PHASES) else "FAIL"


def probe(binary):
    with tempfile.TemporaryDirectory(prefix="node-mbt-http-expression-") as temp:
        cwd = Path(temp)
        shutil.copyfile(HERE / "cache-expression.cjs", cwd / "cache-expression.cjs")
        return {"application": RUN["run"]([binary, "cache-expression.cjs"], cwd)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, required=True)
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--modules", type=Path, default=ROOT / "tests/apps/node_modules")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    node, runtime, modules = args.node.resolve(), args.runtime.resolve(), args.modules.resolve()
    version = RUN["run"]([node, "--version"], ROOT)["stdout"].strip()
    if version != RUN["PIN"]:
        parser.error("Use Node.js " + RUN["PIN"])
    pinned = json.loads((ROOT / "tests/apps/package.json").read_text())["dependencies"]["undici"]
    if json.loads((modules / "undici/package.json").read_text())["version"] != pinned:
        parser.error(f"Use Undici {pinned} from the tests/apps lockfile")
    report = {
        "node": version, "undici": pinned,
        "node_sha256": hashlib.sha256(node.read_bytes()).hexdigest(),
        "runtime_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
        "transport": "HTTP/1.1 over paired Duplex streams, separate processes sharing only a temporary database",
        "comparison": "Exit, stdout, stderr, SQLite check, two Vary variants, ETag, BLOB and compression. "
                      "Each Zstandard size is recorded and must be smaller than 65537. "
                      "The application checks every byte of each decoded response and every origin request.",
        "cases": [],
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)

    def record(name, status, reference, actual):
        print(name, status, flush=True)
        report["cases"].append(dict(name=name, status=status, reference=reference, actual=actual))
        report["summary"] = dict(Counter(case["status"] for case in report["cases"]))
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")

    ref, actual = probe(node), probe(runtime)
    record("private-field-division", RUN["classify"](ref, actual), ref, actual)
    baseline = chain(modules, (node, node, node))
    for name, binaries in (
        ("runtime", (runtime, runtime, runtime)),
        ("node-runtime-node", (node, runtime, node)),
        ("runtime-node-runtime", (runtime, node, runtime)),
    ):
        candidate = chain(modules, binaries)
        record(name, classify(baseline, candidate), baseline, candidate)
    if hashlib.sha256(runtime.read_bytes()).hexdigest() != report["runtime_sha256"]:
        raise RuntimeError("runtime changed during test")
    return int(report["summary"].get("PASS", 0) != len(report["cases"]))


if __name__ == "__main__":
    raise SystemExit(main())
