"""Compare Node's v8 wire with the standalone CLI, including both read directions."""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import shutil
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
APPS = HERE.parent / "apps"
sys.path.insert(0, str(HERE.parent / "buffer"))
from run import run, classify
sys.path.insert(0, str(HERE.parent / "tls"))
from fixtures import make_credentials

MANIFEST = json.loads((HERE / "upstream.json").read_text())


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def setup_modules(parser, modules):
    package = modules / "webpack/package.json"
    lock = APPS / "package-lock.json"
    wanted = json.loads(lock.read_text())["packages"]["node_modules/webpack"]
    if not package.is_file() or json.loads(package.read_text())["version"] != wanted["version"]:
        parser.error("run npm ci --ignore-scripts in tests/apps for the pinned webpack version")
    return dict(version=wanted["version"], integrity=wanted["integrity"], lock_sha256=digest(lock),
                source_sha256=digest(package.parent / "lib/serialization/BinaryMiddleware.js"))


def exchange(script, executables, modules):
    """Each source writes once. Both readers consume each file independently."""
    with TemporaryDirectory(prefix="node-mbt-serialization-") as tmp:
        cwd = Path(tmp)
        shutil.copyfile(script, cwd / script.name)
        if script.stem == "cert":
            with TemporaryDirectory(prefix="node-mbt-certificate-") as credentials:
                make_credentials(Path(credentials))
                shutil.copyfile(Path(credentials) / "server.pem", cwd / "server.pem")
        if script.stem == "webpack":
            (cwd / "node_modules").symlink_to(modules, target_is_directory=True)
        files = {}
        writers = {}
        for owner, exe in executables.items():
            name = owner + ".bin"
            writers[owner] = run(exe, [script.name, "write", name], tmp)
            if (cwd / name).is_file():
                files[owner] = dict(sha256=digest(cwd / name), size=(cwd / name).stat().st_size)
        status = classify(writers["reference"], writers["runtime"])
        if status == "PASS" and len(files) < 2:
            status = "FAIL"
        yield dict(name=script.stem + "/write", kind="wire", status=status,
                   script_sha256=digest(script), files=files, **writers)
        if len(files) == 2:
            status = "PASS" if files["reference"] == files["runtime"] else "DIFF"
        else:
            status = "NOT_RUN"
        yield dict(name=script.stem + "/bytes", kind="wire", status=status, files=files)
        for owner in executables:
            row = dict(name=script.stem + "/read-" + owner, kind="wire",
                       script_sha256=digest(script), status="NOT_RUN")
            if owner in files:
                for dest, exe in executables.items():
                    row[dest] = run(exe, [script.name, "read", owner + ".bin"], tmp)
                row["status"] = classify(row["reference"], row["runtime"])
                if owner == "runtime" and row["status"] == "REFERENCE_FAILURE":
                    row["status"] = "FAIL"
                    row["reason"] = "Node could not read the candidate's payload"
            yield row


def direct(script, executables, flags=(), kind="api", helpers=None):
    with TemporaryDirectory(prefix="node-mbt-serialization-") as tmp:
        root = Path(tmp)
        output = root / ("test/parallel" if helpers else "") / script.name
        output.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(script, output)
        for name, source in (helpers or {}).items():
            target = root / "test" / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
        results = {key: run(exe, [*flags, output.relative_to(root)], tmp)
                   for key, exe in executables.items()}
        status = classify(results["reference"], results["runtime"])
        if status == "FAIL" and "Cannot find module 'internal/test/binding'" in results["runtime"]["stderr"]:
            status = "HELPER_FAILURE"
        return dict(name=script.name, kind=kind, status=status, script_sha256=digest(script), **results)


def official(source, executables):
    root = source.resolve() / "test"
    helpers = {}
    files = []
    for name, expected in MANIFEST["files"].items():
        file = root / name
        if not file.is_file() or digest(file) != expected:
            yield dict(name=name, kind="official", status="NOT_RUN", reason="missing or modified source")
            return
        if name.startswith("parallel/"):
            files.append((file, MANIFEST.get("flags", {}).get(name, ())))
        else:
            helpers[name] = file
    for file, flags in files:
        yield direct(file, executables, flags, "official", helpers)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, default=shutil.which("node"))
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--modules", type=Path, default=APPS / "node_modules")
    parser.add_argument("--official", type=Path, help="Node v26.15.0 source directory")
    parser.add_argument("--out", type=Path)
    opts = parser.parse_args()
    if not opts.node or not opts.node.is_file() or not opts.runtime.is_file():
        parser.error("set --node to Node v26.15.0 and --runtime to the standalone binary")
    node, runtime = opts.node.resolve(), opts.runtime.resolve()
    if node.samefile(runtime):
        parser.error("reference and candidate must be different executables")
    before = digest(runtime)
    with TemporaryDirectory() as cwd:
        version = run(node, ["--version"], cwd)
        if version["exit"] or version["stdout"].strip() != "v26.15.0":
            parser.error("expected Node v26.15.0")
    modules = opts.modules.resolve()
    report = dict(reference=version, reference_sha256=digest(node), commit=MANIFEST["commit"],
                  runtime_sha256=before, webpack=setup_modules(parser, modules), tests=[])
    executables = dict(reference=node, runtime=runtime)
    rows = report["tests"]
    rows.append(direct(HERE / "public.cjs", executables))
    for script in sorted((HERE / "cases").glob("*.cjs")):
        rows.extend(exchange(script, executables, modules))
    if opts.official:
        rows.extend(official(opts.official, executables))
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
