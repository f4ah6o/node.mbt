"""Run unmodified Express and ws over authenticated HTTPS and WSS."""
import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile

from fixtures import make_credentials


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
runner = runpy.run_path(str(HERE.parent / "http2" / "run.py"))


def exercise(server, client, modules, compression):
    with tempfile.TemporaryDirectory(prefix="node-mbt-wss-") as tmp:
        directory = Path(tmp)
        for path in (HERE / "apps").glob("*.cjs"):
            shutil.copyfile(path, directory / path.name)
        (directory / "app-settings.json").write_text(json.dumps({"compression": compression}))
        (directory / "node_modules").symlink_to(modules, target_is_directory=True)
        if client is None:
            shutil.copyfile(HERE.parent / "http2" / "duplex.cjs", directory / "duplex.cjs")
            make_credentials(directory)
            return {"application": runner["run"]([server, "memory.cjs"], directory)}
        return runner["exchange"](server, client, "tls", directory)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--node", type=Path, default=os.getenv("NODE26") or shutil.which("node"))
    p.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    p.add_argument("--modules", type=Path, default=ROOT / "tests/apps/node_modules")
    p.add_argument("--out", required=True, type=Path)
    p.add_argument("--mode", choices=["all", "memory", "tcp"], default="all")
    args = p.parse_args()
    node, runtime, modules = args.node.resolve(), args.runtime.resolve(), args.modules.resolve()
    version = subprocess.check_output([node, "--version"], env=runner["ENV"], text=True).strip()
    if version != runner["PIN"]:
        p.error("Node.js v26.15.0 is required")
    pinned = json.loads((ROOT / "tests/apps/package.json").read_text())["dependencies"]
    report = {"node": version, "runtime_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
              "normalization": "Only the dynamically assigned LISTEN port. "
                               "The fixture validates all 65537 response bytes, both certificates and ALPN.",
              "packages": {}, "cases": []}
    for name in ("express", "ws"):
        manifest = modules / name / "package.json"
        if not manifest.is_file() or json.loads(manifest.read_text())["version"] != pinned[name]:
            p.error(f"Expected {name}@{pinned[name]} under --modules")
        report["packages"][name] = pinned[name]
    cases = []
    if args.mode != "tcp":
        cases.append(("memory", runtime, None))
    if args.mode != "memory":
        cases.extend([("server", runtime, node), ("client", node, runtime), ("both", runtime, runtime)])
    args.out.parent.mkdir(exist_ok=True, parents=True)
    references = {}
    matrix = [(prefix + name, server, client, bool(prefix)) for prefix in ("", "compressed-")
              for name, server, client in cases]
    for name, server, client, compression in matrix:
        transport = ("tls" if client else "memory", compression)
        if transport not in references:
            references[transport] = exercise(node, node if client else None, modules, compression)
        baseline = references[transport]
        actual = exercise(server, client, modules, compression)
        status = runner["classify"](baseline, actual)
        report["cases"].append(dict(name=name, status=status, reference=baseline, native=actual))
        report["summary"] = dict(Counter(row["status"] for row in report["cases"]))
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        print(status, "tls-apps/" + name, flush=True)
    return int(report["summary"].get("PASS", 0) != len(matrix))


if __name__ == "__main__":
    raise SystemExit(main())
