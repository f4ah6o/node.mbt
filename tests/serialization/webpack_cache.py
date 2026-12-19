"""Exercise the real webpack CLI's cross-runtime filesystem cache and invalidation."""
import argparse
from collections import Counter
import json
from pathlib import Path
import shutil
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
APPS = HERE.parent / "apps"
sys.path.insert(0, str(APPS))
from run import COMMIT, ENV, NODE, run, sha256, tree_digest


def build(exe, cwd, mode, step):
    target = cwd / "bundle/index.cjs"
    if target.exists():
        # Each invocation must restore the bundle from inputs or the cache.
        target.rename(cwd / ("previous-" + step + ".cjs"))
    if step == "edit":
        (cwd / "number.cjs").write_text("module.exports = 128;\n")
    argv = [exe, "node_modules/webpack-cli/bin/cli.js", "--config", "webpack.config.cjs", "--no-color"]
    if mode == "sha256":
        argv += ["--env", "sha256"]
    result = run(argv, cwd, 45)
    entry = dict(step=step, build=result, status=result["status"])
    if result["status"] != "EXIT":
        return entry
    if result["exit"] or not target.exists():
        entry["status"] = "UNSUPPORTED" if "WebAssembly" in result["stderr"] else "FAIL"
        return entry
    cached = sorted((cwd / "cache").rglob("*.pack"))
    entry["packs"] = {str(path.relative_to(cwd)): dict(bytes=path.stat().st_size, sha256=sha256(path))
                      for path in cached}
    entry["bundle_sha256"] = sha256(target)
    app = run([exe, "-e", "console.log(require('./bundle/index.cjs').value)"], cwd, 10)
    entry["app"] = app
    if app["status"] != "EXIT":
        entry["status"] = app["status"]
        return entry
    built = [step == "cold", step == "cold", step in ("cold", "edit")]
    expected = [[name, flag, not flag] for name, flag in zip(
        ["./entry.mjs", "./item.mjs", "./number.cjs"], built)]
    wanted = "modules " + json.dumps(expected, separators=(",", ":")) + "\nwebpack compiled successfully\n"
    entry["status"] = "PASS" if (
        result["stdout"] == wanted and not result["stderr"] and cached
        and not app["exit"] and not app["stderr"]
        and app["stdout"] == ("雪19\n" if step in ("cold", "warm") else "雪128\n")
    ) else "FAIL"
    return entry


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, default=shutil.which("node"))
    parser.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    parser.add_argument("--modules", type=Path, default=APPS / "node_modules")
    parser.add_argument("--hash", choices=("sha256", "default"), default="sha256")
    parser.add_argument("--out", type=Path)
    opts = parser.parse_args()
    if not opts.node or not opts.node.is_file() or not opts.runtime.is_file():
        parser.error("set --node to Node v26.15.0 and --runtime to the standalone binary")
    node, runtime, modules = opts.node.resolve(), opts.runtime.resolve(), opts.modules.resolve()
    if node.samefile(runtime):
        parser.error("reference and candidate must be different executables")
    with TemporaryDirectory() as tmp:
        version = run([node, "--version"], Path(tmp), 8)
    if version["exit"] or version["stdout"].strip() != NODE:
        parser.error("expected Node v26.15.0")
    before = sha256(runtime)
    lock = APPS / "package-lock.json"
    dependencies = json.loads(lock.read_text())["packages"]
    packages = {}
    for name in ("webpack", "webpack-cli"):
        dep = dependencies["node_modules/" + name]
        manifest = modules / name / "package.json"
        if not manifest.is_file() or json.loads(manifest.read_text())["version"] != dep["version"]:
            parser.error("run npm ci --ignore-scripts in tests/apps for the pinned webpack versions")
        packages[name] = dict(version=dep["version"], integrity=dep["integrity"],
                              tree_sha256=tree_digest(manifest.parent))
    report = dict(reference=dict(version=version, commit=COMMIT, sha256=sha256(node)), runtime_sha256=before,
                  env={**ENV, "TMPDIR": "<cwd>"}, hash=opts.hash, packages=packages,
                  lock_sha256=sha256(lock), fixture_sha256=tree_digest(HERE / "cache"), tests=[])
    steps = ("cold", "warm", "edit", "reopen")
    baseline = {}
    binaries = {"reference": node, "runtime": runtime}
    for writer in binaries:
        for reader in binaries:
            with TemporaryDirectory(prefix="node-mbt-webpack-cache-") as tmp:
                cwd = Path(tmp)
                shutil.copytree(HERE / "cache", cwd, dirs_exist_ok=True)
                (cwd / "node_modules").symlink_to(modules, target_is_directory=True)
                ready = True
                for step, name in zip(steps, [writer, reader, reader, writer]):
                    row = dict(step=step, status="NOT_RUN", writer=writer, reader=reader, engine=name)
                    if ready:
                        row.update(build(binaries[name], cwd, opts.hash, step))
                        if row["status"] == "PASS":
                            if writer == reader == "reference":
                                baseline[step] = row["bundle_sha256"]
                            elif row["bundle_sha256"] != baseline.get(step):
                                row["status"] = "DIFF"
                        ready = row["status"] in ("PASS", "DIFF")
                    report["tests"].append(row)
                    print(row["status"], writer, reader, step, flush=True)
    report["summary"] = Counter(row["status"] for row in report["tests"])
    report["runtime_unchanged"] = sha256(runtime) == before
    print(dict(report["summary"]))
    if opts.out:
        opts.out.parent.mkdir(parents=True, exist_ok=True)
        opts.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    return int(not report["runtime_unchanged"] or report["summary"]["PASS"] != len(report["tests"]))


if __name__ == "__main__":
    raise SystemExit(main())
