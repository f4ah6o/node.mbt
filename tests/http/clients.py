"""Use the same locked, unmodified HTTP clients with Node.js and node-mbt."""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
RUN = runpy.run_path(str(HERE.parent / "http2" / "run.py"))
PROFILES = ("node-fetch", "undici-h2c", "undici-h2", "undici-h1",
            "undici-pipeline", "undici-multiplex")


def exercise(server, client, modules, profile, memory, receipt):
    with tempfile.TemporaryDirectory(prefix="node-mbt-clients-") as temp:
        cwd = Path(temp)
        for source in (HERE / "clients").glob("*.cjs"):
            shutil.copyfile(source, cwd / source.name)
        (cwd / "profile.json").write_text(json.dumps({"profile": profile, "receipt": receipt}))
        (cwd / "node_modules").symlink_to(modules, target_is_directory=True)
        secure = profile == "undici-h2"
        if memory:
            shutil.copyfile(HERE.parent / "http2/duplex.cjs", cwd / "duplex.cjs")
            if secure:
                runpy.run_path(str(HERE.parent / "tls/fixtures.py"))["make_credentials"](cwd)
            return {"application": RUN["run"]([client, "memory.cjs"], cwd)}
        return RUN["exchange"](server, client, "tls" if secure else "tcp", cwd)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--node", type=Path, required=True)
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--modules", type=Path, default=ROOT / "tests/apps/node_modules")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--mode", choices=("all", "memory", "client", "server"), default="all")
    parser.add_argument("--app", action="append", choices=PROFILES)
    parser.add_argument("--immediate-trailers", action="store_true",
                        help="Reproduce Undici's early HTTP/2 trailer delivery with a paused TCP download")
    args = parser.parse_args()
    node, runtime, modules = args.node.resolve(), args.runtime.resolve(), args.modules.resolve()
    version = subprocess.check_output([node, "--version"], env=RUN["ENV"], text=True).strip()
    if version != RUN["PIN"]:
        parser.error("Use Node.js " + RUN["PIN"])
    profiles = args.app or PROFILES
    packages = {}
    pinned = json.loads((ROOT / "tests/apps/package.json").read_text())["dependencies"]
    for profile in profiles:
        package = "undici" if profile.startswith("undici-") else profile
        expected = pinned[package]
        actual = json.loads((modules / package / "package.json").read_text())["version"]
        if actual != expected:
            parser.error(f"Use {package} {expected} from the tests/apps lockfile")
        packages[package] = actual
    report = {
        "node": version, "runtime_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
        "packages": packages, "normalization": "Only the LISTEN port assigned by the OS. The fixtures compare "
        "the connection count at each request and every byte of the binary responses. Concurrent jobs "
        "are identified by their input index. HTTP/1 must deliver response headers in request order. "
        "Receipt means the client acknowledges all bodies on an extra stream before the HTTP/2 trailers.",
        "cases": [],
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    for profile in profiles:
        for mode in ("memory", "client", "server"):
            if args.mode not in ("all", mode):
                continue
            memory = mode == "memory"
            receipt = profile == "undici-multiplex" and not (memory or args.immediate_trailers)
            ref = exercise(node, node, modules, profile, memory, receipt)
            candidate = exercise(node if mode == "client" else runtime, node if mode == "server" else runtime,
                                 modules, profile, memory, receipt)
            status = RUN["classify"](ref, candidate)
            print(profile, mode, status, flush=True)
            report["cases"].append(dict(profile=profile, mode=mode, receipt=receipt, status=status,
                                        reference=ref, actual=candidate))
            report["summary"] = dict(Counter(c["status"] for c in report["cases"]))
            args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    return int(report["summary"].get("PASS", 0) != len(report["cases"]))


if __name__ == "__main__":
    raise SystemExit(main())
