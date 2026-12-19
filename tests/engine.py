"""Exercise the installed command with no executable search path."""
import argparse
import json
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
CASES = [
    ("eval", ["-p", "21*2"], 0, "42\n", ""),
    ("host", ["-e", "console.log(process.env.TEST_VALUE,process.cwd().endsWith('case'));console.error('stderr')"],
     0, "dummy true\n", "stderr\n"),
    ("promise", ["-e", "Promise.resolve(41).then(x=>console.log(x+1));process.nextTick(()=>console.log('tick'))"],
     0, "tick\n42\n", ""),
    ("throw", ["-e", "throw new Error('probe')"], 1, "", "Error: probe"),
    ("exit", ["-e", "try {process.exit(7)} catch (e) {console.log('caught')}"], 7, "", ""),
    ("unref", ["-e", "process.exitCode=9;setTimeout(()=>console.log('late'),30000).unref()"], 9, "", ""),
    ("timer", ["-e", "process.once('beforeExit',()=>setTimeout(()=>console.log('more'),1));"
                "process.on('exit',c=>console.log('exit',c));setImmediate(()=>console.log('check'))"],
     0, "check\nmore\nexit 0\n", ""),
]


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    p.add_argument("--out", type=Path)
    args = p.parse_args()
    records = []
    with tempfile.TemporaryDirectory() as tmp:
        cwd = Path(tmp) / "case"
        cwd.mkdir()
        for name, argv, code, out, err in CASES:
            cmd = [str(args.runtime.resolve()), *argv]
            try:
                proc = subprocess.run(cmd, env={"PATH": "/nonexistent", "TEST_VALUE": "dummy"},
                                      cwd=cwd, text=True, capture_output=True, timeout=5)
                ok = proc.returncode == code and proc.stdout == out and (
                    err in proc.stderr if name == "throw" else err == proc.stderr)
                status = "PASS" if ok else "CRASH" if proc.returncode < 0 else "FAIL"
                record = dict(name=name, argv=cmd, status=status, exit=proc.returncode,
                              stdout=proc.stdout, stderr=proc.stderr)
            except subprocess.TimeoutExpired as ex:
                record = dict(name=name, argv=cmd, status="TIMEOUT", exit=None,
                              stdout=(ex.stdout or b"").decode(), stderr=(ex.stderr or b"").decode())
            print(f"{record['status']} engine/{name}")
            if record["status"] != "PASS":
                print(record)
            records.append(record)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(records, ensure_ascii=False, indent=2) + "\n")
    return int(any(r["status"] != "PASS" for r in records))


if __name__ == "__main__":
    raise SystemExit(main())
