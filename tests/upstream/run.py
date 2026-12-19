"""Execute complete files from a checksum-pinned Node source archive."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
VERSION = "v26.15.0"
COMMIT = "d818f1a89471e73fe9d139b743784b7a9d24224c"
ARCHIVE = "node-" + VERSION + ".tar.xz"
SHA = "b41e7fba2d7ecb25d3a6155bb6a4308023ac1df783e05ae078d3e24340235f4b"
# These are upstream files, including the test harness. No rewriting, preload,
# environment flag for skipping checks, or substitutions in the tested code.
FIXTURES = {
    "empty.txt", "x.txt", "loop.js", "baz.js", "a.js", "path-resolve.js",
    "mime-whatwg.js", "mime-whatwg-generated.js", "url-tests-additional.js",
    "url-searchparams.js", "wpt/url/resources/urltestdata.json",
    "wpt/url/resources/urltestdata-javascript-only.json", "wpt/url/resources/setters_tests.json",
    "worker-data.cjs", "worker-data.mjs", "pseudo-multimember-gzip.z",
    "pseudo-multimember-gzip.gz", "person.jpg",
}
EXCLUDED = {
    "test-fs-promises-file-handle-readFile.js":
        "This upstream file reads the host's /proc/sys/kernel/hostname outside the test directory."
}


def sha(file):
    h = hashlib.sha256()
    with file.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def prepare(archive, destination, tests):
    if sha(archive) != SHA:
        raise ValueError(f"Use the unmodified nodejs.org/dist/{VERSION}/{ARCHIVE}")
    wanted = {"parallel/" + key for key in tests} | {"fixtures/" + key for key in FIXTURES}
    hashes = {}
    prefix = f"node-{VERSION}/test/"
    with tarfile.open(archive, "r|xz") as tar:
        for item in tar:
            if not item.isfile() or not item.name.startswith(prefix):
                continue
            suffix = item.name[len(prefix):]
            support = suffix.startswith("common/") and suffix.endswith((".js", ".mjs", ".cjs", ".json"))
            if not support and suffix not in wanted:
                continue
            path = destination / "test" / suffix
            if not path.resolve().is_relative_to(destination):
                raise ValueError("Invalid source path")
            path.parent.mkdir(exist_ok=True, parents=True)
            with tar.extractfile(item) as src, path.open("xb") as out:
                shutil.copyfileobj(src, out)
            hashes[suffix] = sha(path)
    for name, spec in tests.items():
        if hashes.get("parallel/" + name) != spec["sha256"]:
            raise ValueError(f"Mismatched source: {name}")
    if not {"common/index.js", "common/tmpdir.js"} <= set(hashes):
        raise ValueError("Missing test helper")
    return hashes


def files(cwd):
    result = {}
    for p in cwd.rglob("*"):
        key = str(p.relative_to(cwd))
        if p.is_symlink():
            result[key] = {"link": os.readlink(p)}
        elif p.is_file():
            result[key] = {"size": p.stat().st_size, "sha256": sha(p)}
        elif p.is_dir():
            result[key] = {"directory": True}
    return result


def run(binary, source, cwd, timeout):
    env = {"LANG": "C.UTF-8", "PATH": "/nonexistent", "TMPDIR": str(cwd),
           "NODE_TEST_DIR": str(cwd), "NODE_DISABLE_COMPILE_CACHE": "1", "TZ": "UTC"}
    argv = [str(binary), str(source)]
    start = time.monotonic()
    try:
        process = subprocess.run(argv, cwd=cwd, env=env, capture_output=True,
                                 stdin=subprocess.DEVNULL, timeout=timeout)
        code, out, err = process.returncode, process.stdout, process.stderr
    except subprocess.TimeoutExpired as e:
        code, out, err = None, e.stdout or b"", e.stderr or b""
    return dict(argv=argv, cwd=str(cwd), env=env, exit=code, stdout=out.decode(errors="replace"),
                stderr=err.decode(errors="replace"), stdout_sha256=hashlib.sha256(out).hexdigest(),
                stderr_sha256=hashlib.sha256(err).hexdigest(), files=files(cwd),
                elapsed_ms=round(1000 * (time.monotonic() - start), 3))


def normalized(text):
    text = re.sub(r"^\(node:\d+\)", "(node:<pid>)", text, flags=re.MULTILINE)
    if re.search(r"^ℹ duration_ms [0-9.]+$", text, re.MULTILINE):
        text = re.sub(r"^(ℹ duration_ms )[0-9.]+$", r"\1<elapsed>", text, flags=re.MULTILINE)
        text = re.sub(r"^( *[✔✖﹣⚠] .*) \([0-9.]+ms\)(?= # |$)", r"\1 (<elapsed>ms)", text, flags=re.MULTILINE)
    return text


def classify(a, b, diff):
    if a["exit"] != 0:
        return "REFERENCE_TIMEOUT" if a["exit"] is None else "REFERENCE_FAIL"
    if b["exit"] is None:
        return "TIMEOUT"
    if b["exit"] < 0:
        return "CRASH"
    if b["exit"] and "/test/common/" in b["stderr"] and "Cannot find module" in b["stderr"]:
        return "HELPER_FAIL"
    if b["exit"] and re.search("bad option|not implemented|Cannot find module|No such built-in", b["stderr"]):
        return "UNSUPPORTED"
    if b["exit"]:
        return "FAIL"
    skipped = r"^1\.\.0 # Skip"
    if re.search(skipped, a["stdout"], re.I):
        return "SKIP" if re.search(skipped, b["stdout"], re.I) else "REFERENCE_SKIP"
    if re.search(skipped, b["stdout"], re.I):
        return "CANDIDATE_SKIP"
    if diff:
        return "DIFF"
    return "PASS"


def exercise(source, spec, opts):
    name = source.name
    row = dict(name=name, **spec)
    if name in EXCLUDED:
        return dict(row, status="NOT_RUN", reason=EXCLUDED[name])
    with tempfile.TemporaryDirectory(prefix="node-mbt-official-") as work:
        cwd = Path(work) / "cwd"
        cwd.mkdir()
        left = run(opts.node, source, cwd, opts.timeout)
        shutil.rmtree(cwd)
        cwd.mkdir()
        right = run(opts.runtime, source, cwd, opts.timeout)
        diff = [key for key in ("exit", "files") if left[key] != right[key]]
        for key in ("stdout", "stderr"):
            if normalized(left[key]) != normalized(right[key]):
                diff.append(key)
        return dict(row, reference=left, candidate=right, status=classify(left, right, diff), differences=diff)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, default=os.getenv("NODE26", shutil.which("node")))
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--archive", type=Path, default=ROOT / ".deps" / ARCHIVE)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--case", action="append")
    parser.add_argument("--group", action="append")
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--timeout", type=float, default=90)
    opts = parser.parse_args()
    opts.node = opts.node.resolve(strict=True)
    opts.runtime = opts.runtime.resolve(strict=True)
    if opts.node.samefile(opts.runtime) or subprocess.check_output([opts.node, "--version"], env={}, text=True).strip() != VERSION:
        parser.error(f"Independent CLI and {VERSION} reference are required")
    selection = json.loads((HERE / "selection.json").read_text())
    tests = {name: spec for name, spec in selection.items()
             if (not opts.case or name in opts.case) and (not opts.group or spec["group"] in opts.group)}
    if not tests or (opts.case and set(opts.case) != set(tests)):
        parser.error("No matching complete selection")
    opts.out.parent.mkdir(exist_ok=True, parents=True)
    report = dict(reference=VERSION, commit=COMMIT, archive=ARCHIVE, sha256=SHA,
                  reference_sha256=sha(opts.node), runtime_sha256=sha(opts.runtime),
                  normalization="Only the warning process ID and node:test spec elapsed times may vary.",
                  planned=len(tests), tests=[])
    with tempfile.TemporaryDirectory(prefix="node-mbt-node-source-") as tmp:
        tree = Path(tmp)
        report["source_sha256"] = prepare(opts.archive, tree, tests)
        with ThreadPoolExecutor(max_workers=opts.jobs) as executor:
            def compare(name):
                return exercise(tree / "test/parallel" / name, tests[name], opts)
            for row in executor.map(compare, tests):
                report["tests"].append(row)
                if row["status"] != "PASS":
                    print(row["status"], row["name"], row.get("differences", []), flush=True)
                if len(report["tests"]) % 20 == 0:
                    opts.out.write_text(json.dumps(report, ensure_ascii=False) + "\n")
    if report["runtime_sha256"] != sha(opts.runtime):
        raise RuntimeError("Runtime changed during the run")
    report["summary"] = dict(Counter(t["status"] for t in report["tests"]))
    opts.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print("upstream", report["summary"])
    return int(any(t["status"] not in ("PASS", "SKIP") for t in report["tests"]))


if __name__ == "__main__":
    raise SystemExit(main())
