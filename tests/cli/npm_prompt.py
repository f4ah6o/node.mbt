"""Compare the unmodified npm prompt packages in the pinned Node.js distribution."""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
PACKAGES = {"read": "5.0.1", "mute-stream": "3.0.0", "promzard": "3.0.1"}
CASES = {
    "editor": (["editor.cjs"], b""),
    "line": (["prompt.cjs", "line"], "青緑\n".encode()),
    "default": (["prompt.cjs", "line"], b"\n"),
    "template": (["prompt.cjs", "template"], b"cyan\n"),
    "template-default": (["prompt.cjs", "template"], b"\n"),
}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def manifest(root):
    return {f.relative_to(root).as_posix(): digest(f)
            for f in sorted(root.rglob("*")) if f.is_file()}


def exercise(executable, args, data, source):
    with tempfile.TemporaryDirectory(prefix="npm-read-") as scratch:
        work = Path(scratch)
        shutil.copytree(source, work, dirs_exist_ok=True)
        env = {"PATH": "/nonexistent", "LANG": "C.UTF-8", "TZ": "UTC",
               "HOME": scratch, "TMPDIR": scratch}
        try:
            proc = subprocess.run([executable, *args], input=data, cwd=work, env=env,
                                  capture_output=True, timeout=15)
            code, out, err = proc.returncode, proc.stdout, proc.stderr
        except subprocess.TimeoutExpired as exc:
            code, out, err = None, exc.stdout or b"", exc.stderr or b""
        return {"exit": code, "stdout": out.decode("utf-8", "backslashreplace"),
                "stderr": err.decode("utf-8", "backslashreplace"),
                "stdout_sha256": hashlib.sha256(out).hexdigest(),
                "stderr_sha256": hashlib.sha256(err).hexdigest(),
                "files_after": manifest(work)}


def classify(reference, candidate):
    def finished(result):
        return result["exit"] == 0 and result["stdout"].endswith("done\n")
    if not finished(reference):
        return "REFERENCE_FAIL"
    if candidate["exit"] is None:
        return "TIMEOUT"
    if not finished(candidate):
        return "FAIL"
    return "PASS" if reference == candidate else "DIFF"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", required=True, type=Path)
    parser.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    parser.add_argument("--out", type=Path, required=True)
    opts = parser.parse_args()
    node, runtime = opts.node.resolve(), opts.runtime.resolve()
    if node.samefile(runtime) or subprocess.check_output([node, "--version"], env={}).strip() != b"v26.15.0":
        parser.error("Use Node.js v26.15.0 and a separate native executable.")
    dependencies = node.parent.parent / "lib/node_modules/npm/node_modules"
    rows = []
    report = dict(reference_sha256=digest(node), runtime_sha256=digest(runtime),
                  packages=PACKAGES, tests=rows)
    with tempfile.TemporaryDirectory(prefix="npm-cli-") as scratch:
        source = Path(scratch)
        shutil.copytree(HERE / "npm-prompt", source, dirs_exist_ok=True)
        for package, version in PACKAGES.items():
            src = dependencies / package
            meta = src / "package.json"
            if not meta.is_file() or json.loads(meta.read_bytes())["version"] != version:
                parser.error(f"Expected {package}@{version} from the official binary archive")
            shutil.copytree(src, source / "node_modules" / package)
        report["inputs"] = manifest(source)
        for name, (args, data) in CASES.items():
            reference = exercise(node, args, data, source)
            candidate = exercise(runtime, args, data, source)
            status = classify(reference, candidate)
            rows.append(dict(name=name, status=status, stdin=data.decode(), args=args,
                             reference=reference, candidate=candidate))
            print(name, status, flush=True)
    report["summary"] = dict(Counter(row["status"] for row in rows))
    report["runtime_sha256_after"] = digest(runtime)
    opts.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    return report["runtime_sha256_after"] != report["runtime_sha256"] or any(
        row["status"] != "PASS" for row in rows)


if __name__ == "__main__":
    raise SystemExit(main())
