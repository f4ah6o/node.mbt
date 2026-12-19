"""Run unmodified npm worker clients from tests/apps/package-lock.json."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
from collections import Counter

HERE = Path(__file__).resolve().parent
APPS = HERE.parent / "apps"
sys.path.insert(0, str(APPS))
from run import COMMIT, ENV, NODE, Case, compare, run, sha256, tree_digest


def execute(binary, modules, case, inputs):
    with tempfile.TemporaryDirectory(prefix="node-mbt-worker-app-") as tmp:
        cwd = Path(tmp)
        (cwd / "node_modules").symlink_to(modules, target_is_directory=True)
        for name, source in inputs.items():
            (cwd / name).write_text(source)
        result = run([binary, *case.args], cwd, 20)
        result["emit"] = {}
        result["emit_sha256"] = {}
        for path in cwd.iterdir():
            if path.name in case.files or path.name == "node_modules" or not path.is_file():
                continue
            result["emit"][path.name] = path.read_bytes().decode("utf-8", "backslashreplace")
            result["emit_sha256"][path.name] = sha256(path)
        return result


def normalized(result):
    # Both CLIs print the process id on the warning line. All other text,
    # including the decision to emit the warning, remains significant.
    return {**result, "stderr": re.sub(
        r"(?m)^\(node:\d+\) ESLintPoorConcurrencyWarning:",
        "(node:<pid>) ESLintPoorConcurrencyWarning:", result["stderr"])}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--modules", type=Path, default=APPS / "node_modules")
    parser.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    parser.add_argument("--node", type=Path, default=os.getenv("NODE26") or shutil.which("node"))
    parser.add_argument("--out", type=Path)
    opts = parser.parse_args()
    if not opts.node or not opts.node.is_file() or not opts.runtime.is_file():
        parser.error("set --node to the Node v26.15.0 binary and build dist/node-mbt first")
    runtime, node, modules = opts.runtime.resolve(), opts.node.resolve(), opts.modules.resolve()
    if runtime.samefile(node):
        parser.error("reference and candidate must be distinct executables")
    with tempfile.TemporaryDirectory(prefix="node-mbt-worker-version-") as tmp:
        version = run([node, "--version"], Path(tmp), 10)
    if version["exit"] or version["stdout"].strip() != NODE:
        parser.error("reference must be Node v26.15.0")
    lock = APPS / "package-lock.json"
    packages = json.loads(lock.read_text())["packages"]
    used = {}
    for name in ("jest-worker", "iconv-lite", "workerpool", "pino", "thread-stream", "eslint", "prettier"):
        file = modules / name / "package.json"
        if not file.is_file():
            parser.error(f"missing {name}. Run npm ci --ignore-scripts in tests/apps")
        installed = json.loads(file.read_text())["version"]
        pinned = packages["node_modules/" + name]
        if installed != pinned["version"]:
            parser.error(f"unexpected {name} version {installed}")
        used[name] = dict(version=installed, integrity=pinned["integrity"],
                          tree_sha256=tree_digest(file.parent))
    report = {
        "reference": dict(version=version, commit=COMMIT, sha256=sha256(node)),
        "runtime_sha256": sha256(runtime), "packages": used, "lock_sha256": sha256(lock),
        "env": {**ENV, "TMPDIR": "<cwd>"}, "tests": [],
        "normalization": "Replace only the process id on ESLintPoorConcurrencyWarning.",
    }
    sources = {f"{key}.mjs": f'let {key}="日本語";console.log({key});\n' for key in "abc"}
    for case in (
        Case("jest-worker", "parallel", ("jest-worker.cjs",), files=("jest-worker.cjs", "job.cjs")),
        Case("workerpool", "transfer", ("workerpool.cjs",), files=("workerpool.cjs", "workerpool-job.cjs")),
        Case("pino", "file", ("pino.cjs",), files=("pino.cjs",)),
        Case("pino", "multistream", ("pino.cjs", "--multi"), files=("pino.cjs",)),
        Case("eslint", "parallel", (modules / "eslint/bin/eslint.js", "--concurrency", "2",
             "--config", "eslint.config.mjs", "--fix", *sources),
             files=("eslint.config.mjs", "observe.mjs")),
        Case("prettier", "parallel", (modules / "prettier/bin/prettier.cjs", "--experimental-cli",
             "--no-cache", "--parallel-workers", "2", "--config-path", "prettier.config.mjs",
             "--write", "--log-level", "silent", *sources),
             files=("prettier.config.mjs", "observe.mjs")),
    ):
        inputs = {name: (HERE / "apps" / name).read_text() for name in case.files}
        observe = "observe.mjs" in case.files
        if observe:
            inputs.update(sources)
        reference = execute(node, modules, case, inputs)
        candidate = execute(runtime, modules, case, inputs)
        status, reason = compare(case, normalized(reference), normalized(candidate))
        if observe and (reference["emit"].get("workers.log") != "start\nstart\n" or
                        any(reference["emit"].get(key) in (None, source) for key, source in sources.items())):
            status, reason = "NOT_RUN", "reference did not start two workers and rewrite all sources"
        if case.group == "pino" and not reference["emit"].get("events.log"):
            status, reason = "NOT_RUN", "reference did not write the requested log"
        result = dict(name=case.group + "/" + case.name, status=status, reason=reason,
                      reference=reference, candidate=candidate, inputs=inputs)
        print(status, result["name"], reason)
        report["tests"].append(result)
    report["summary"] = Counter(r["status"] for r in report["tests"])
    report["runtime_unchanged"] = report["runtime_sha256"] == sha256(runtime)
    if opts.out:
        opts.out.parent.mkdir(parents=True, exist_ok=True)
        opts.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    return int(not report["runtime_unchanged"] or report["summary"]["PASS"] != len(report["tests"]))


if __name__ == "__main__":
    raise SystemExit(main())
