"""Inspect the actual link and trace process creation, if ptrace is available."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

p = argparse.ArgumentParser()
p.add_argument("--out", required=True, type=Path)
p.add_argument("guest", nargs=argparse.REMAINDER)
args = p.parse_args()
root = Path(__file__).resolve().parents[1]
out = args.out.resolve()
out.mkdir(exist_ok=True, parents=True)
binary = root / "dist/node-mbt"
link_map = root / "build/node-mbt.map"
shutil.copyfile(link_map, out / "node-mbt.map")
report = {"binary_sha256": hashlib.sha256(binary.read_bytes()).hexdigest()}
for name, cmd in [("libraries", ["ldd", str(binary)]),
                  ("dynamic", ["readelf", "-d", str(binary)]),
                  ("host", ["ar", "t", "build/host.a"]),
                  ("symbols", ["nm", "-C", str(binary)]),
                  ("link", ["moon", "build", "--dry-run", "--release", "--target", "native", "src/native"])]:
    proc = subprocess.run(cmd, cwd=root, text=True, capture_output=True, check=True)
    (out / (name + ".txt")).write_text(proc.stdout)
    report[name] = dict(argv=cmd, exit=proc.returncode, stderr=proc.stderr,
                        stdout=name + ".txt")
inputs = link_map.read_text() + (out / "libraries.txt").read_text() + (out / "symbols.txt").read_text()
report["libnode_or_v8_hits"] = sorted(set(re.findall(
    r"(?:\blibnode(?:\.a|\.so[.0-9]*)|\blibv8(?:\.a|\.so[.0-9]*)|node::Start\(|v8::Isolate::)", inputs)))
report["quickjs_linked"] = "qjs-quickjs.o" in inputs and "JS_NewRuntime" in inputs
trace = out / "exec.trace"
guest = args.guest or ["-e", "Promise.resolve(1).then(console.log);setTimeout(()=>console.log(2),2)"]
with tempfile.TemporaryDirectory() as temp:
    if shutil.which("strace"):
        cmd = [shutil.which("strace"), "-qq", "-f", "-o", str(trace),
               "-e", "trace=execve,execveat,fork,vfork,clone,clone3", str(binary), *guest]
        proc = subprocess.run(cmd, env={"PATH": "/nonexistent", "LANG": "C.UTF-8"},
                              cwd=temp, capture_output=True, text=True, timeout=30)
        log = trace.read_text() if trace.exists() else ""
        execs = [s for s in log.splitlines() if re.search(r"\bexecve(?:at)?\(", s)]
        forks = [s for s in log.splitlines() if re.search(r"\b(?:v?fork|clone3?)\(", s)
                 and "CLONE_THREAD" not in s and "= -1 " not in s]
        result = "UNAVAILABLE" if not execs else (
            "PASS" if len(execs) == 1 and not forks and proc.returncode == 0 else "FAIL")
        report["trace"] = dict(argv=cmd, exit=proc.returncode, stdout=proc.stdout, stderr=proc.stderr,
                               status=result, execs=execs, subprocesses=forks)
    else:
        report["trace"] = {"status": "UNAVAILABLE", "reason": "strace not installed"}
(out / "audit.json").write_text(json.dumps(report, indent=2) + "\n")
print("libnode/v8", report["libnode_or_v8_hits"], "QuickJS", report["quickjs_linked"],
      "trace", report["trace"]["status"])
if report["libnode_or_v8_hits"] or not report["quickjs_linked"] or report["trace"]["status"] == "FAIL":
    raise SystemExit(1)
