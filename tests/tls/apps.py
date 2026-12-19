"""Compare unmodified web applications over authenticated HTTPS, HTTP/2 and WSS."""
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
        if fixture == "framework":
            shutil.copyfile(HERE.parent / "apps/fixtures/hono-app.mjs", directory / "hono-app.mjs")
            shutil.copyfile(HERE.parent / "http2/app-client.cjs", directory / "app-client.cjs")
        (directory / "app-settings.json").write_text(json.dumps(settings))
        if settings.get("upload"):
            (directory / "fixture.bin").write_bytes(bytes(range(256)) * 512 + "送信".encode("utf-8"))
        (directory / "node_modules").symlink_to(modules, target_is_directory=True)
        credentials = {"pfx": settings.get("pfx", False)}
        if client is None:
            if not (directory / "memory.cjs").exists():
                shutil.copyfile(HERE / "apps/memory.cjs", directory / "memory.cjs")
            shutil.copyfile(HERE.parent / "http2" / "duplex.cjs", directory / "duplex.cjs")
            make_credentials(directory, **credentials)
            return {"application": runner["run"]([server, "memory.cjs"], directory)}
        return runner["exchange"](server, client, "tls", directory, credentials=credentials)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--node", type=Path, default=os.getenv("NODE26") or shutil.which("node"))
    p.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    p.add_argument("--modules", type=Path, default=ROOT / "tests/apps/node_modules")
    p.add_argument("--out", required=True, type=Path)
    p.add_argument("--mode", choices=["all", "memory", "tcp", "client"], default="all",
                   help="client uses the independent runtime against a Node.js TCP server")
    p.add_argument("--app", choices=["all", "express-ws", "socketio", "framework", "pfx", "signed", "upload"],
                   default="all")
    p.add_argument("--repeat", type=int, default=1, help="repeat each comparison with fresh credentials")
    args = p.parse_args()
    if args.repeat < 1:
        p.error("--repeat must be positive")
    node, runtime, modules = args.node.resolve(), args.runtime.resolve(), args.modules.resolve()
    version = subprocess.check_output([node, "--version"], env=runner["ENV"], text=True).strip()
    if version != runner["PIN"]:
        p.error("Node.js v26.15.0 is required")
    pinned = json.loads((ROOT / "tests/apps/package.json").read_text())["dependencies"]
    report = {"node": version, "runtime_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
              "normalization": "Only the dynamically assigned LISTEN port. "
                               "The fixtures check mTLS, all 65537 WSS or 32769 Socket.IO response bytes, "
                               "HTTPS connection reuse, ALPN and the selected transport. "
                               "The upload profile compares the parsed multipart data and all downloaded bytes.",
              "packages": {}, "cases": []}
    packages, profiles = [], []
    if args.app in ("all", "express-ws", "pfx"):
        packages.extend(("express", "ws"))
    if args.app in ("all", "express-ws"):
        profiles.extend([
            ("", "apps", {"compression": False, "keepAlive": False}),
            ("compressed-", "apps", {"compression": True, "keepAlive": False}),
            ("keepalive-compressed-", "apps", {"compression": True, "keepAlive": True}),
        ])
    if args.app in ("all", "pfx"):
        profiles.append(("pfx-", "apps", {"compression": True, "keepAlive": True, "pfx": True}))
    if args.app in ("all", "socketio"):
        packages.extend(("socket.io", "socket.io-client"))
        profiles.extend(("socketio-" + mode + "-", "socketio", {"transport": mode, "keepAlive": False})
                        for mode in ("websocket", "polling", "upgrade"))
    if args.app in ("all", "framework"):
        packages.extend(("fastify", "hono", "@hono/node-server", "axios"))
        profiles.extend((name + "-", "framework", {"framework": name})
                        for name in ("fastify", "hono"))
    if args.app in ("all", "signed"):
        packages.extend(("hono", "@hono/node-server"))
        profiles.append(("hono-signed-", "signed", {"keepAlive": True}))
    if args.app in ("all", "upload"):
        packages.extend(("hono", "@hono/node-server", "node-fetch"))
        profiles.append(("hono-upload-", "signed", {"keepAlive": True, "upload": True}))
    for name in dict.fromkeys(packages):
        manifest = modules / name / "package.json"
        if not manifest.is_file() or json.loads(manifest.read_text())["version"] != pinned[name]:
            p.error(f"Expected {name}@{pinned[name]} under --modules")
        report["packages"][name] = pinned[name]
    cases = []
    if args.mode in ("all", "memory"):
        cases.append(("memory", runtime, None))
    if args.mode == "client":
        cases.append(("client", node, runtime))
    elif args.mode != "memory":
        cases.extend([("server", runtime, node), ("client", node, runtime), ("both", runtime, runtime)])
    args.out.parent.mkdir(exist_ok=True, parents=True)
    references = {}
    matrix = [(prefix + name + (f"-{i}" if args.repeat > 1 else ""), server, client,
               (prefix, i), fixture, settings)
              for i in range(1, args.repeat + 1)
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
