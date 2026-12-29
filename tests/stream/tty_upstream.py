"""Differential tests with stdin, stdout and stderr on one fresh Linux PTY.

Pass --node-source for the hash-pinned v26.15.0 test/pseudo-tty programs.
No shell, stty, controlling terminal or interactive input is required.
"""
import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import select
import subprocess
import tempfile
import termios
import time

HERE = Path(__file__).resolve().parent
VERSION = "v26.15.0"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def environment(work):
    return {"PATH": "/nonexistent", "LANG": "C.UTF-8", "TERM": "xterm",
            "TZ": "UTC", "HOME": work, "TMPDIR": work}


def execute(binary, script, flags, args):
    with tempfile.TemporaryDirectory(prefix="node-tty-") as work:
        master, slave = os.openpty()
        try:
            termios.tcsetwinsize(slave, (31, 99))
            original = termios.tcgetattr(slave)
            command = [binary, *flags, script, *args]
            start = time.monotonic()
            wire = bytearray()
            with subprocess.Popen(command, env=environment(work), cwd=work, start_new_session=True,
                                  stdin=slave, stdout=slave, stderr=slave) as process:
                try:
                    while process.poll() is None:
                        if time.monotonic() - start >= 15:
                            break
                        if select.select([master], [], [], 0.05)[0]:
                            wire.extend(os.read(master, 65536))
                    code = process.returncode
                finally:
                    if process.poll() is None:
                        process.kill()
                        process.wait()
                while select.select([master], [], [], 0)[0]:
                    wire.extend(os.read(master, 65536))
            restored = termios.tcgetattr(slave) == original
        finally:
            os.close(master)
            os.close(slave)
        # The streams are intentionally merged on a real terminal. Do not
        # strip ANSI escapes, CRs, spaces or warning text from the comparison.
        normalized = re.sub(rb"(?m)^\(node:\d+\)(?= Warning:)", b"(node:<pid>)", wire)
        return {"exit": code, "restored": restored, "bytes": len(wire),
                "wire_sha256": digest(wire), "normalized_sha256": digest(normalized),
                "elapsed_ms": round((time.monotonic() - start) * 1000),
                "skipped": bool(re.search(rb"(?im)^1\.\.0 # skip", wire)),
                "output": normalized.decode("utf-8", errors="backslashreplace")}


def classify(ref, candidate):
    for prefix, result in (("REFERENCE_", ref), ("", candidate)):
        if result["exit"] is None:
            return prefix + "TIMEOUT"
        if result["exit"] or not result["restored"]:
            return prefix + "FAIL"
        if result["skipped"]:
            return prefix + "SKIP"
    return "PASS" if ref["normalized_sha256"] == candidate["normalized_sha256"] else "DIFF"


def programs(source):
    flags = ["--expose-internals", "--no-warnings"]
    for order in ["EO", "OE", "eO", "oE", "EE", "OO", "e", "o"]:
        yield "order/" + order, HERE / "fixtures/tty-order.cjs", flags, [order]
    if source is None:
        return
    pinned = json.loads((HERE / "tty_upstream.json").read_text())
    for name, expected in pinned.items():
        script = source / "test/pseudo-tty" / name
        data = script.read_bytes()
        if digest(data) != expected:
            raise ValueError(f"Expected {VERSION} source for {name}")
        match = re.search(r"^// Flags: (.*)$", data.decode(), re.M)
        options = match[1].split() if match else []
        if options not in ([], flags):
            raise ValueError(f"Unexpected flags on {name}")
        yield "pseudo-tty/" + name, script, options, []


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", required=True, type=Path)
    parser.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    parser.add_argument("--node-source", type=Path)
    parser.add_argument("--out", type=Path)
    opts = parser.parse_args()
    node, runtime = opts.node.resolve(), opts.runtime.resolve()
    if runtime.samefile(node):
        parser.error("Reference and runtime must be different executables")
    with tempfile.TemporaryDirectory(prefix="node-tty-version-") as work:
        version = subprocess.check_output([node, "--version"], cwd=work, env=environment(work))
    if version.strip().decode() != VERSION:
        parser.error(f"Expected {VERSION}")
    data = {"reference": VERSION, "reference_sha256": digest(node.read_bytes()),
            "runtime_sha256": digest(runtime.read_bytes()), "tests": []}
    tests = list(programs(opts.node_source.resolve() if opts.node_source else None))
    for name, script, flags, args in tests:
        ref = execute(node, script, flags, args)
        candidate = execute(runtime, script, flags, args)
        status = classify(ref, candidate)
        print(status, name, flush=True)
        data["tests"].append({"name": name, "sha256": digest(script.read_bytes()), "flags": flags,
                              "args": args, "reference": ref, "candidate": candidate, "status": status})
    data["summary"] = dict(Counter(t["status"] for t in data["tests"]))
    if opts.out:
        opts.out.write_text(json.dumps(data, indent=2) + "\n")
    if data["summary"].get("PASS", 0) != len(tests):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
