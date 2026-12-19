"""Check the actual QuickJS worker collection trigger, heap cap and stack budget."""
import argparse
import hashlib
import json
from pathlib import Path
import resource
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path)
    opts = parser.parse_args()
    runtime = ROOT / "dist/node-mbt"
    engine = ROOT / "build/quickjs.c"
    archive = ROOT / "build"
    if not runtime.is_file() or not engine.is_file():
        parser.error("run make first")
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    records = []

    def check(command, directory, env=None):
        argv = list(map(str, command))
        try:
            p = subprocess.run(argv, cwd=directory, env=env, text=True, timeout=60, capture_output=True)
            status = "PASS" if p.returncode == 0 else "CRASH" if p.returncode < 0 else "FAIL"
            entry = dict(argv=argv, status=status, exit=p.returncode, stdout=p.stdout, stderr=p.stderr)
        except subprocess.TimeoutExpired:
            entry = dict(argv=argv, status="TIMEOUT", exit=None)
        records.append(entry)
        print(entry["status"], argv[0])
        return entry["status"] == "PASS"

    def digest(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()

    before = digest(runtime)
    with tempfile.TemporaryDirectory(prefix="node-mbt-worker-limits-") as tmp:
        directory = Path(tmp)
        env = {"PATH": "/nonexistent", "LC_ALL": "C.UTF-8", "NODE_DISABLE_COMPILE_CACHE": "1"}
        check([runtime, HERE / "limits.cjs"], tmp, env)
        # A limit may be hit during parser scratch allocation, bootstrap
        # evaluation, startup decoding or guest code. Each run has a fresh
        # process so a failure in one stage cannot conceal the others.
        for cap in (0.25, 0.5, 1.5, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 24):
            check([runtime, HERE / "limits.cjs", "cap", cap], tmp, env)
        objects = [archive / f"qjs-{name}.o" for name in ("cutils", "dtoa", "libregexp", "libunicode")]
        if check(["cc", "-D_GNU_SOURCE", "-O0", "-fwrapv", "-fno-strict-aliasing",
                  "-I", archive, "-isystem", ROOT / ".deps/quickjs/src/native",
                  HERE / "budget.c", *objects, "-lm", "-lpthread", "-ldl", "-o", "budget"], tmp):
            check([directory / "budget"], tmp, env)
    result = {
        "engine": "QuickJS",
        "scope": "runtime-only, one JS heap and no V8 generation or JIT code range",
        "runtime_sha256": before, "runtime_unchanged": before == digest(runtime),
        "generated_quickjs_sha256": digest(engine), "checks": records,
    }
    if opts.out:
        opts.out.parent.mkdir(parents=True, exist_ok=True)
        opts.out.write_text(json.dumps(result, indent=2) + "\n")
    return int(not result["runtime_unchanged"] or any(r["status"] != "PASS" for r in records))


if __name__ == "__main__":
    raise SystemExit(main())
