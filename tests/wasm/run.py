"""Compare WAT fixtures and exchange real sql.js and SWC outputs between both CLIs."""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE.parent / "serialization"))
from interop import classify, digest, exchange, run

ENGINE = ROOT / ".deps/wasmtime-v51.0.2-x86_64-linux-c-api"
ARCHIVE = ENGINE / "lib/libwasmtime.a"
ARCHIVE_SHA = "aaa8c1d9ad78f34ae4ec3196854d515e55e9e0ea2b50299358accf279e985e4e"


def build(work, cc, report):
    exe = work / "wat"
    commands = [[cc, "-O2", "-I", ENGINE / "include", HERE / "wat.c",
                 ARCHIVE, "-lm", "-lpthread", "-ldl", "-o", exe]]
    sources = sorted((HERE / "fixtures").glob("*.wat"))
    commands.extend([exe, path, work / (path.stem + ".wasm")] for path in sources)
    report["build"] = []
    for cmd in commands:
        argv = list(map(str, cmd))
        try:
            result = subprocess.run(argv, cwd=work, capture_output=True, timeout=45,
                                    env={"PATH": os.defpath, "TMPDIR": str(work), "LANG": "C.UTF-8"})
            row = dict(argv=argv, exit=result.returncode, stdout=result.stdout.decode(),
                       stderr=result.stderr.decode(), status="PASS" if not result.returncode else "FAIL")
        except subprocess.TimeoutExpired:
            row = dict(argv=argv, exit=None, status="TIMEOUT")
        report["build"].append(row)
        if row["status"] != "PASS":
            print(row["status"], argv[0], file=sys.stderr)
            return False
    report["fixtures"] = {path.name: dict(wat_sha256=digest(path),
                          binary_sha256=digest(work / (path.stem + ".wasm"))) for path in sources}
    return True


def execute(script, source, exe, args=()):
    with TemporaryDirectory(prefix="node-mbt-wasm-") as tmp:
        for wasm in source.glob("*.wasm"):
            shutil.copyfile(wasm, Path(tmp) / wasm.name)
        shutil.copyfile(script, Path(tmp) / script.name)
        flags = ["--expose-gc"] if script.name == "ownership.cjs" else []
        return run(exe, [*flags, script.name, *args], tmp, timeout=12)


def package(parser, modules, name, script, wasm):
    lock = HERE.parent / "apps/package-lock.json"
    wanted = json.loads(lock.read_text())["packages"].get("node_modules/" + name)
    if not wanted:
        parser.error("dependency missing from tests/apps/package-lock.json: " + name)
    root = modules / name
    file = root / "package.json"
    if not file.is_file() or json.loads(file.read_text())["version"] != wanted["version"]:
        parser.error("install the fixed dependencies using npm ci --ignore-scripts in tests/apps")
    return dict(version=wanted["version"], integrity=wanted["integrity"],
                lock_sha256=digest(lock), script_sha256=digest(root / script),
                wasm_sha256=digest(root / wasm))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, default=shutil.which("node"))
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--modules", type=Path, help="tests/apps/node_modules to include sql.js")
    parser.add_argument("--swc", action="store_true", help="also compile TSX using @swc/wasm")
    parser.add_argument("--known-gaps", action="store_true", help="include currently unsupported instructions")
    parser.add_argument("--cc", default="cc")
    parser.add_argument("--out", type=Path)
    opts = parser.parse_args()
    if opts.swc and not opts.modules:
        parser.error("--swc also needs --modules tests/apps/node_modules")
    if not opts.node or not opts.node.is_file() or not opts.runtime.is_file():
        parser.error("set --node to Node v26.15.0 and --runtime to the standalone binary")
    if not ARCHIVE.is_file() or digest(ARCHIVE) != ARCHIVE_SHA:
        parser.error("expected pinned Wasmtime v51.0.2 static archive from make deps")
    node, runtime = opts.node.resolve(), opts.runtime.resolve()
    if node.samefile(runtime):
        parser.error("reference and candidate must be different executables")
    before = digest(runtime)
    with TemporaryDirectory() as cwd:
        version = run(node, ["--version"], cwd)
        if version["exit"] or version["stdout"].strip() != "v26.15.0":
            parser.error("reference must be v26.15.0")
    report = dict(reference=version, reference_sha256=digest(node),
                  commit="d818f1a89471e73fe9d139b743784b7a9d24224c",
                  runtime_sha256=before, engine=ENGINE.name, library_sha256=ARCHIVE_SHA,
                  sql_js="NOT_RUN: pass --modules", swc="NOT_RUN: pass --modules and --swc", tests=[])
    binaries = dict(reference=node, runtime=runtime)
    with TemporaryDirectory(prefix="node-mbt-wasm-build-") as tmp:
        work = Path(tmp)
        success = build(work, opts.cc, report)
        for script in sorted((HERE / "cases").glob("*.[cm]js")):
            row = dict(name=script.name, kind="api", script_sha256=digest(script), status="NOT_RUN")
            if success:
                for name, exe in binaries.items():
                    row[name] = execute(script, work, exe)
                row["status"] = classify(row["reference"], row["runtime"])
            report["tests"].append(row)
        if opts.known_gaps:
            script = HERE / "unsupported.cjs"
            for operation in ("wait", "notify"):
                row = dict(name=operation + ".wasm", kind="wasm-atomics",
                           script_sha256=digest(script), status="NOT_RUN")
                if success:
                    for name, exe in binaries.items():
                        row[name] = execute(script, work, exe, [operation])
                    row["status"] = classify(row["reference"], row["runtime"])
                report["tests"].append(row)
    if opts.modules:
        modules = opts.modules.resolve()
        report["sql_js"] = package(parser, modules, "sql.js", "dist/sql-wasm.js", "dist/sql-wasm.wasm")
        for row in exchange(HERE / "sqlite.cjs", binaries, modules):
            row["kind"] = "sql.js"
            report["tests"].append(row)
        if opts.swc:
            report["swc"] = package(parser, modules, "@swc/wasm", "wasm.js", "wasm_bg.wasm")
            for row in exchange(HERE / "swc.cjs", binaries, modules, write_timeout=150):
                row["kind"] = "@swc/wasm"
                report["tests"].append(row)
    rows = report["tests"]
    report["runtime_unchanged"] = digest(runtime) == before
    report["summary"] = {kind: Counter(row["status"] for row in rows if row["kind"] == kind)
                         for kind in sorted({row["kind"] for row in rows})}
    for row in rows:
        print(row["status"], row["name"])
    print(json.dumps(report["summary"]))
    if opts.out:
        opts.out.parent.mkdir(parents=True, exist_ok=True)
        opts.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    return int(not report["runtime_unchanged"] or any(row["status"] != "PASS" for row in rows))


if __name__ == "__main__":
    raise SystemExit(main())
