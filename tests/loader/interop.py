"""The Node reference owns the parent in both runs. Only the child varies."""
from pathlib import Path
import argparse
import json
import runpy
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
helper = runpy.run_path(str(ROOT / "tests/compare.py"))
cases = helper["CASES"]["ipc"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", required=True, type=Path)
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--out", type=Path, required=True)
    opts = parser.parse_args()
    node, runtime = opts.node.resolve(strict=True), opts.runtime.resolve(strict=True)
    if node.samefile(runtime) or subprocess.check_output([node, "--version"], env={}).strip() != b"v26.15.0":
        parser.error("Use Node v26.15.0 and the standalone CLI")
    results = []
    for name in ("advanced", "advanced-split", "send-socket-acknowledged", "stdio-positions", "stdio-pipes"):
        files = dict(cases[name])
        if "execPath:process.argv[2]" not in files["main.cjs"]:
            raise ValueError("Missing explicit runtime selection")
        with tempfile.TemporaryDirectory(prefix="node-mbt-protocol-") as directory:
            cwd = Path(directory) / "cwd"
            def run(child):
                helper["write_sources"](cwd, files)
                receipt = helper["execute"](node, cwd, dict(files, __args__=[str(child)]))
                shutil.rmtree(cwd)
                return receipt
            left, right = run(node), run(runtime)
        diff = [key for key in ("exit", "stdout", "stderr", "effects") if left[key] != right[key]]
        status = ("REFERENCE_FAILED" if left["exit"] != 0 or not left["stdout"]
                  else right["state"] if right["state"] != "EXIT"
                  else "DIFF" if diff else "PASS")
        print(status, "node-parent/" + name, *diff, flush=True)
        results.append(dict(name=name, files=files, reference=left, candidate=right,
                            status=status, differences=diff))
    opts.out.parent.mkdir(parents=True, exist_ok=True)
    opts.out.write_text(json.dumps(dict(parent="Node.js v26.15.0", reference_sha256=helper["digest"](node),
        runtime_sha256=helper["digest"](runtime), tests=results), ensure_ascii=False, indent=2)+"\n")
    return int(any(t["status"] != "PASS" for t in results))


if __name__ == "__main__":
    raise SystemExit(main())
