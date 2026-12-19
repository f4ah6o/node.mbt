"""Compare unmodified grpc-js, its Protobuf codec and both ends of local RPC calls."""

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
RUN = runpy.run_path(str(HERE / "run.py"))
VERSIONS = {"@grpc/grpc-js": "1.14.7", "@grpc/proto-loader": "0.8.1"}


def exercise(server, client, modules, transport, recovery=False):
    with tempfile.TemporaryDirectory(prefix="node-mbt-grpc-") as temp:
        cwd = Path(temp)
        for source in (HERE / "grpc").iterdir():
            if source.suffix in (".cjs", ".proto"):
                shutil.copyfile(source, cwd / source.name)
        if recovery:
            for source in (HERE / "grpc/recovery").glob("*.cjs"):
                shutil.copyfile(source, cwd / source.name)
        (cwd / "node_modules").symlink_to(modules, target_is_directory=True)
        if transport == "codec":
            return {"application": RUN["run"]([client, "codec.cjs"], cwd)}
        if transport.startswith("wire-"):
            shutil.copyfile(HERE / "duplex.cjs", cwd / "duplex.cjs")
            kind = transport.removeprefix("wire-")
            if kind == "tls":
                runpy.run_path(str(HERE.parent / "tls/fixtures.py"))["make_credentials"](cwd)
            return {"application": RUN["run"]([client, "wire.cjs", kind], cwd)}
        return RUN["exchange"](server, client, transport, cwd)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--node", type=Path, required=True)
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--modules", type=Path, default=ROOT / "tests/apps/node_modules")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--mode", choices=("all", "codec", "wire", "tcp", "tls", "recovery"), default="all")
    args = parser.parse_args()
    node, runtime, modules = args.node.resolve(), args.runtime.resolve(), args.modules.resolve()
    version = subprocess.check_output([node, "--version"], env=RUN["ENV"], text=True).strip()
    if version != RUN["PIN"]:
        parser.error("Use Node.js " + RUN["PIN"])
    for name, expected in VERSIONS.items():
        manifest = modules / name / "package.json"
        if not manifest.is_file() or json.loads(manifest.read_text())["version"] != expected:
            parser.error(f"Use {name} {expected} from the tests/apps lockfile")
    report = {
        "node": version, "runtime_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
        "packages": VERSIONS, "normalization": "Only the ephemeral LISTEN port. Codec is a local "
        "serialization test. Wire uses a JS Duplex with a grpc-js server and HTTP/2 client. "
        "TCP and mTLS run unary, client, server and bidirectional streaming, "
        "binary metadata, status trailers, an application error and graceful shutdown. "
        "Recovery uses cancellation, a transient application error and a subsequent success. "
        "Only the TCP and mTLS profiles use grpc-js's own retry policy.",
        "cases": [],
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    profiles = [(kind, False) for kind in ("codec", "wire-h2c", "wire-tls", "tcp", "tls")]
    profiles.extend((kind, True) for kind in ("wire-h2c", "wire-tls", "tcp", "tls"))
    for transport, recovery in profiles:
        if args.mode not in ("all", transport.split("-")[0]) and not (args.mode == "recovery" and recovery):
            continue
        reference = exercise(node, node, modules, transport, recovery)
        cases = [(transport, runtime, runtime)] if transport not in ("tcp", "tls") else [
            (transport + "-client", node, runtime), (transport + "-server", runtime, node),
            (transport + "-both", runtime, runtime),
        ]
        for name, server, client in cases:
            if recovery:
                name = "recovery-" + name
            actual = exercise(server, client, modules, transport, recovery)
            status = RUN["classify"](reference, actual)
            print(name, status, flush=True)
            report["cases"].append(dict(case=name, status=status, reference=reference, actual=actual))
            report["summary"] = dict(Counter(c["status"] for c in report["cases"]))
            args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    return int(report["summary"].get("PASS", 0) != len(report["cases"]))


if __name__ == "__main__":
    raise SystemExit(main())
