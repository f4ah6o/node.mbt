"""Re-run semver with file access limited to its tree, node-mbt and its ELF dependencies."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
APP = runpy.run_path(str(HERE.parent / "apps/run.py"))


def digest(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


def capture(command, cwd, env):
    command = list(map(str, command))
    p = subprocess.run(command, cwd=cwd, env=env, capture_output=True, text=True,
                       stdin=subprocess.DEVNULL, timeout=20)
    return dict(argv=command, exit=p.returncode, stdout=p.stdout, stderr=p.stderr)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    p.add_argument("--node", type=Path, required=True)
    p.add_argument("--semver", type=Path)
    p.add_argument("--out", type=Path, required=True)
    args = p.parse_args()
    node, binary = args.node.resolve(), args.runtime.resolve()
    package = args.semver or node.parents[1] / "lib/node_modules/npm/node_modules/semver"
    if (subprocess.check_output([node, "--version"], env={}).strip() != b"v26.15.0"
            or APP["tree_digest"](package) != APP["SEMVER_TREE"]):
        p.error("Use Node v26.15.0 and its bundled semver")
    report = dict(mode="native-linux-landlock", reference_sha256=digest(node), runtime_sha256=digest(binary),
                  semver_tree_sha256=APP["SEMVER_TREE"], files={}, tests=[])
    with tempfile.TemporaryDirectory(prefix="node-mbt-isolation-") as tmp:
        tmp = Path(tmp)
        folder = tmp / "tree"
        libs = folder / "lib"
        libs.mkdir(parents=True)
        gate = tmp / "guard"
        subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-O2", HERE / "exec.c", "-o", gate], check=True)
        loader = Path(re.search(r"interpreter: (.+?)\]", subprocess.check_output(
            ["readelf", "-lW", binary], text=True)).group(1))
        report["interpreter"] = dict(path=str(loader), sha256=digest(loader))
        raw = subprocess.check_output(["ldd", binary], env={"PATH":"/usr/bin:/bin"}, text=True)
        for name, path in re.findall(r"^\s*(\S+) => (/[^ ]+) ", raw, re.M):
            if not re.fullmatch(r"lib[A-Za-z0-9+_.-]+", name) or name.startswith(("libnode", "libv8")):
                raise ValueError("Unexpected runtime dependency")
            shutil.copyfile(path, libs / name)
            report["files"][name] = digest(libs / name)
        exe = folder / "node-mbt"
        shutil.copy2(binary, exe)
        semver = folder / "semver"
        shutil.copytree(package, semver)
        env = {"PATH": "", "LD_LIBRARY_PATH": str(libs), "LANG": "C", "TZ": "UTC"}
        report["env"] = env
        report["access"] = "Landlock: tree read/execute, ELF interpreter read/execute, /bin/sh read must fail with EACCES."
        for case in APP["cases"](semver, folder / "node_modules"):
            if case.group != "semver":
                continue
            ref = capture([node, *case.args], folder, APP["ENV"])
            got = capture([gate, folder, loader, exe, *case.args], folder, env)
            if got["exit"] == 125:
                status = "BLOCKED"
            elif got["exit"] == 126:
                status = "POLICY_FAILED"
            elif ref["exit"] != case.exit_code:
                status = "REFERENCE_FAILED"
            elif any(ref[k] != got[k] for k in ("exit", "stdout", "stderr")):
                status = "DIFF"
            else:
                status = "PASS"
            report["tests"].append(dict(name=case.name, status=status, reference=ref, runtime=got))
            if status in ("BLOCKED", "POLICY_FAILED"):
                report["status"] = status
                break
        else:
            report["status"] = "PASS" if len(report["tests"]) == 9 and all(
                t["status"] == "PASS" for t in report["tests"]) else "FAIL"
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, indent=2) + "\n")
    print("minimal environment", report["status"], len(report["tests"]))
    return int(report["status"] != "PASS")


if __name__ == "__main__":
    raise SystemExit(main())
