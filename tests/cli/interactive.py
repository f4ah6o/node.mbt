"""REPL conversations with an open stdin pipe. Wait for each actual prompt."""
from collections import Counter
import argparse
import hashlib
import json
import os
from pathlib import Path
import select
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
SESSIONS = {
    "arithmetic": ["const x=7", "x**2", "_+1"],
    "multiline": ["function demo(x){", "return x*2", "}", "demo(7)"],
    "module": ["require('node:path').basename('/a/b')", "Buffer.from('abc').toString('hex')"],
    "await": ["let sum = await Promise.resolve(123)", "sum+1"],
}
GREETINGS = {"reference": "Welcome to Node.js v26.15.0.",
             "candidate": "Welcome to node.mbt 0.1.0 (QuickJS 2026-06-04)."}


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def session(binary, lines, cwd):
    argv = [str(binary), "-i"]
    env = {"PATH": "/nonexistent", "NODE_REPL_HISTORY": "", "LANG": "C.UTF-8", "TMPDIR": cwd}
    buf = bytearray()
    state = "EXIT"
    with subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, bufsize=0) as proc:
        try:
            for line in lines + [".exit"]:
                mark = len(buf)
                limit = time.monotonic() + 6
                while not buf[mark:].endswith((b"> ", b"| ")):
                    remaining = limit - time.monotonic()
                    if remaining <= 0 or not select.select([proc.stdout], [], [], remaining)[0]:
                        raise TimeoutError()
                    data = os.read(proc.stdout.fileno(), 4096)
                    if not data:
                        raise EOFError()
                    buf.extend(data)
                proc.stdin.write((line + "\n").encode())
            out, err = proc.communicate(timeout=6)
        except (EOFError, BrokenPipeError, TimeoutError, subprocess.TimeoutExpired) as error:
            state = "TIMEOUT" if isinstance(error, (TimeoutError, subprocess.TimeoutExpired)) else "EARLY_EXIT"
            proc.kill()
            out, err = proc.communicate()
        if proc.returncode < 0 and state == "EXIT":
            state = "CRASH"
    buf.extend(out)
    return dict(argv=argv, env=env, cwd=cwd, stdin=lines + [".exit"], state=state, exit=proc.returncode,
                stdout=buf.decode(errors="replace"), stderr=err.decode(errors="replace"),
                files={str(p.relative_to(cwd)):sha(p) for p in Path(cwd).rglob("*") if p.is_file()})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", required=True, type=Path)
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--out", type=Path, required=True)
    opt = parser.parse_args()
    node, runtime = opt.node.resolve(), opt.runtime.resolve()
    if node.samefile(runtime) or subprocess.check_output([node, "--version"], env={}).strip() != b"v26.15.0":
        parser.error("Use the independent executable and the specified oracle")
    rows = []
    for name, lines in SESSIONS.items():
        with tempfile.TemporaryDirectory(prefix="node-mbt-prompt-") as cwd:
            ref = session(node, lines, cwd)
        with tempfile.TemporaryDirectory(prefix="node-mbt-prompt-") as cwd:
            sample = session(runtime, lines, cwd)
        first, _, a = ref["stdout"].partition("\n")
        second, _, b = sample["stdout"].partition("\n")
        differences = [k for k in ("exit", "stderr", "files") if ref[k] != sample[k]]
        if a != b:
            differences.append("transcript")
        if second != GREETINGS["candidate"]:
            differences.append("runtime identity")
        status = ("REFERENCE_FAILED" if ref["state"] != "EXIT" or ref["exit"] or first != GREETINGS["reference"]
                  else sample["state"] if sample["state"] != "EXIT" else "DIFF" if differences else "PASS")
        rows.append(dict(name=name, status=status, reference=ref, candidate=sample, differences=differences))
        print(status, "repl/" + name, *differences, flush=True)
    summary = Counter(row["status"] for row in rows)
    opt.out.parent.mkdir(parents=True, exist_ok=True)
    opt.out.write_text(json.dumps(dict(reference_sha256=sha(node), runtime_sha256=sha(runtime), tests=rows,
                                       identity_checks=GREETINGS, summary=summary), indent=2) + "\n")
    return int(summary["PASS"] != len(rows))


if __name__ == "__main__":
    raise SystemExit(main())
