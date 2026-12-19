"""Run unmodified Express, ws and Socket.IO over authenticated HTTPS and WSS."""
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


def exercise(server, client, modules, fixture, settings):
    with tempfile.TemporaryDirectory(prefix="node-mbt-wss-") as tmp:
        directory = Path(tmp)
        for path in (HERE / fixture).glob("*.cjs"):
            shutil.copyfile(path, directory / path.name)
        (directory / "app-settings.json").write_text(json.dumps(settings))
        (directory / "node_modules").symlink_to(modules, target_is_directory=True)
        if client is None:
            shutil.copyfile(HERE / "apps" / "memory.cjs", directory / "memory.cjs")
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
    p.add_argument("--app", choices=["all", "express-ws", "socketio"], default="all")
    args = p.parse_args()
    node, runtime, modules = args.node.resolve(), args.runtime.resolve(), args.modules.resolve()
    version = subprocess.check_output([node, "--version"], env=runner["ENV"], text=True).strip()
    if version != runner["PIN"]:
        p.error("Node.js v26.15.0 is required")
    pinned = json.loads((ROOT / "tests/apps/package.json").read_text())["dependencies"]
    report = {"node": version, "runtime_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
              "normalization": "Only the dynamically assigned LISTEN port. "
                               "The fixtures check mTLS, all 65537 WSS or 32769 Socket.IO response bytes, "
                               "HTTPS connection reuse and the selected transport.",
              "packages": {}, "cases": []}
    packages, profiles = [], []
    if args.app != "socketio":
        packages.extend(("express", "ws"))
        profiles.extend([
            ("", "apps", {"compression": False, "keepAlive": False}),
            ("compressed-", "apps", {"compression": True, "keepAlive": False}),
            ("keepalive-compressed-", "apps", {"compression": True, "keepAlive": True}),
        ])
    if args.app != "express-ws":
        packages.extend(("socket.io", "socket.io-client"))
        profiles.extend(("socketio-" + mode + "-", "socketio", {"transport": mode, "keepAlive": False})
                        for mode in ("websocket", "polling", "upgrade"))
    for name in packages:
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
    matrix = [(prefix + name, server, client, prefix, fixture, settings)
              for prefix, fixture, settings in profiles
              for name, server, client in cases]
    for name, server, client, prefix, fixture, settings in matrix:
        transport = ("tls" if client else "memory", prefix)
        if transport not in references:
            references[transport] = exercise(node, node if client else None, modules, fixture, settings)
        baseline = references[transport]
        actual = exercise(server, client, modules, fixture, settings)
        status = runner["classify"](baseline, actual)
        report["cases"].append(dict(name=name, status=status, reference=baseline, native=actual))
        report["summary"] = dict(Counter(row["status"] for row in report["cases"]))
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        print(status, "tls-apps/" + name, flush=True)
    return int(report["summary"].get("PASS", 0) != len(matrix))


if __name__ == "__main__":
    raise SystemExit(main())
