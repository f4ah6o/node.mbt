#!/usr/bin/env python3
"""Compare the unmodified Node v26.15.0 npm CLI with a local-only source tree."""

import argparse
import base64
import gzip
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
from collections import Counter
from pathlib import Path, PurePosixPath

from run import COMMIT, ENV, HERE, NODE, comparable, run, sha256, tree_digest

# Hash of the original deps/npm directory in the Node.js source archive, including tests.
NPM_TREE = "e48a88b60388775c7381ef1d78fb021d782e1ade08adccbe1cfe6eda9f9bae23"
SOURCE = HERE.parents[1] / ".deps" / f"node-{NODE}.tar.xz"
SOURCE_SHA256 = "b41e7fba2d7ecb25d3a6155bb6a4308023ac1df783e05ae078d3e24340235f4b"
NPM = "11.21.3"
CASES = {
    "version": ("--version",),
    "get": ("pkg", "get", "name", "version"),
    "set": ("pkg", "set", "description=試験"),
    "delete": ("pkg", "delete", "keywords"),
    "bad-field": ("pkg", "set", "missing-value"),
    "inventory": ("ls", "--depth=0", "--json"),
    "missing": ("ls", "--depth=0", "--json"),
    "pack": ("pack", "--dry-run", "--json", "./project"),
    "install": ("install", "--json"),
    "ci": ("ci", "--json"),
    "tarball": ("ci", "--json"),
    "multi-install": ("install", "--json"),
    "reinstall": ("install", "--json"),
    "uninstall": ("uninstall", "pkg-b", "--json"),
}


def unpack_npm(destination):
    prefix = f"node-{NODE}/deps/npm/"
    with SOURCE.open("rb") as source:
        digest = hashlib.sha256()
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
        if digest.hexdigest() != SOURCE_SHA256:
            raise ValueError("source archive hash differs from the official release")
        source.seek(0)
        with tarfile.open(fileobj=source, mode="r|xz") as stream:
            for member in stream:
                if not member.name.startswith(prefix) or member.isdir():
                    continue
                path = PurePosixPath(member.name[len(prefix):])
                if not member.isfile() or path.is_absolute() or ".." in path.parts:
                    raise ValueError("unexpected npm archive member")
                target = destination / path
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open("xb") as output:
                    shutil.copyfileobj(stream.extractfile(member), output)
    return destination


def contents(name):
    metadata = {"name": "sample", "private": True, "version": "1.0.0",
                "keywords": ["temporary"], "main": "index.cjs"}
    files = {".npmrc": "", "index.cjs": "module.exports = 42;\n"}
    if name in ("install", "ci", "missing", "tarball"):
        path = "sample-lib-1.2.3.tgz" if name == "tarball" else "vendor"
        metadata["dependencies"] = {"sample-lib": "file:" + path}
        files["index.cjs"] = "console.log(require('sample-lib') * 7);\n"
        files["vendor/index.cjs"] = "module.exports = 6;\n"
        files["vendor/package.json"] = '{"name":"sample-lib","version":"1.2.3","main":"index.cjs"}\n'
    elif name == "multi-install":
        metadata["dependencies"] = {
            "pkg-a": "file:packages/pkg-a",
            "pkg-b": "file:packages/pkg-b",
        }
        files["index.mjs"] = (
            "import pkgA from 'pkg-a';\n"
            "import { format } from 'pkg-b';\n"
            "console.log(JSON.stringify({ a: pkgA(3), b: format('ok') }));\n"
        )
        files["packages/pkg-shared/package.json"] = (
            '{"name":"pkg-shared","version":"2.1.0","main":"index.cjs"}\n'
        )
        files["packages/pkg-shared/index.cjs"] = (
            "module.exports = { scale: (n) => n * 10, label: 'v2' };\n"
        )
        files["packages/pkg-a/package.json"] = (
            '{"name":"pkg-a","version":"1.0.0","main":"index.cjs",'
            '"dependencies":{"pkg-shared":"file:../pkg-shared"}}\n'
        )
        files["packages/pkg-a/index.cjs"] = (
            "const shared = require('pkg-shared');\n"
            "module.exports = (n) => shared.scale(n);\n"
        )
        files["packages/pkg-b/package.json"] = (
            '{"name":"pkg-b","version":"1.0.0","type":"module",'
            '"exports":{".":"./index.mjs"},'
            '"dependencies":{"pkg-shared":"file:../pkg-shared"}}\n'
        )
        files["packages/pkg-b/index.mjs"] = (
            "import shared from 'pkg-shared';\n"
            "export const format = (s) => `${s}:${shared.label}`;\n"
        )
    elif name == "reinstall":
        metadata["dependencies"] = {"sample-lib": "file:sample-lib-1.0.0.tgz"}
        files["index.cjs"] = "console.log(require('sample-lib'));\n"
        files["vendor/index.cjs"] = "module.exports = 'v1';\n"
        files["vendor/package.json"] = '{"name":"sample-lib","version":"1.0.0","main":"index.cjs"}\n'
    elif name == "uninstall":
        metadata["dependencies"] = {
            "pkg-a": "file:packages/pkg-a",
            "pkg-b": "file:packages/pkg-b",
        }
        files["index.cjs"] = "console.log(require('pkg-a'));\n"
        files["packages/pkg-a/package.json"] = '{"name":"pkg-a","version":"1.0.0","main":"index.cjs"}\n'
        files["packages/pkg-a/index.cjs"] = "module.exports = 'kept';\n"
        files["packages/pkg-b/package.json"] = '{"name":"pkg-b","version":"1.0.0","main":"index.cjs"}\n'
        files["packages/pkg-b/index.cjs"] = "module.exports = 'removed';\n"
    files["package.json"] = json.dumps(metadata, indent=2) + "\n"
    return files


def setup_guard(root):
    (root / "outside-dummy").write_text("dummy\n")
    if sys.platform != "linux":
        return {"status": "NOT_RUN", "reason": "Linux Landlock required"}
    command = ["cc", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror",
               str(HERE / "npm_guard.c"), "-o", str(root / "guard")]
    try:
        compiler = subprocess.run(command, cwd=root, text=True, capture_output=True, timeout=20,
                                  env={"PATH": "/usr/bin:/bin", "LANG": "C", "TMPDIR": str(root)})
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"status": "NOT_RUN", "command": command, "reason": str(exc)}
    return {"status": "PASS" if compiler.returncode == 0 else "NOT_RUN", "command": command,
            "exit": compiler.returncode, "stdout": compiler.stdout, "stderr": compiler.stderr}


def execute(root, opts, name, runtime, files):
    with tempfile.TemporaryDirectory(dir=root, prefix="workspace-") as tmp:
        cwd = Path(tmp)
        project = cwd / "project"
        for path, data in files.items():
            target = project / path
            target.parent.mkdir(exist_ok=True, parents=True)
            target.write_text(data)
            target.chmod(0o644)
        for path in ("user.npmrc", "global.npmrc"):
            (cwd / path).touch()
        guard = [root / "guard", opts.npm_root, runtime]
        prefix = [*guard, opts.npm_root / "bin/npm-cli.js", f"--prefix={project}",
                  f"--userconfig={cwd}/user.npmrc", f"--globalconfig={cwd}/global.npmrc",
                  f"--cache={cwd}/cache", "--ignore-scripts", "--no-audit", "--no-fund",
                  "--offline", "--no-update-notifier", "--logs-max=0", "--registry=http://127.0.0.1/"]
        steps = {}
        if name == "ci":
            steps["prepare"] = ["install", "--package-lock-only", "--json"]
        elif name == "tarball":
            steps["archive"] = ["pack", "--json", f"--pack-destination={project}", "./project/vendor"]
            steps["prepare"] = ["install", "--json"]
        elif name == "reinstall":
            steps["archive_v1"] = ["pack", "--json", f"--pack-destination={project}", "./project/vendor"]
            steps["prepare"] = ["install", "--json"]
        elif name == "uninstall":
            steps["prepare"] = ["install", "--json"]
        completed = {}
        for phase, args in steps.items():
            prior = run([*prefix, *args], cwd, opts.timeout)
            if prior["exit"] != 0:
                return {**completed, **prior, "phase": phase}
            completed[phase] = prior
        if name == "reinstall":
            initial = run([*guard, project / "index.cjs"], cwd, opts.timeout)
            if initial["exit"] != 0:
                return {**completed, **initial, "phase": "initial"}
            completed["initial"] = initial
            shutil.rmtree(project / "node_modules")
            clean_ci = run([*prefix, "ci", "--json"], cwd, opts.timeout)
            if clean_ci["exit"] != 0:
                return {**completed, **clean_ci, "phase": "clean_ci"}
            completed["clean_ci"] = clean_ci
            (project / "vendor/package.json").write_text(
                '{"name":"sample-lib","version":"1.1.0","main":"index.cjs"}\n'
            )
            (project / "vendor/index.cjs").write_text("module.exports = 'v2';\n")
            pkg_meta = json.loads((project / "package.json").read_text())
            pkg_meta["dependencies"]["sample-lib"] = "file:sample-lib-1.1.0.tgz"
            (project / "package.json").write_text(json.dumps(pkg_meta, indent=2) + "\n")
            archive_v2 = run([*prefix, "pack", "--json", f"--pack-destination={project}", "./project/vendor"],
                             cwd, opts.timeout)
            if archive_v2["exit"] != 0:
                return {**completed, **archive_v2, "phase": "archive_v2"}
            completed["archive_v2"] = archive_v2
        result = run([*prefix, *CASES[name]], cwd, opts.timeout)
        result.update(completed)
        if name in ("install", "ci", "tarball", "multi-install", "reinstall", "uninstall") and result["exit"] == 0:
            entry = "index.mjs" if name == "multi-install" else "index.cjs"
            result["generated"] = run([*guard, project / entry], cwd, opts.timeout)
        if name in ("tarball", "reinstall", "uninstall") and result["exit"] == 0:
            result["listing"] = run([*prefix, "ls", "--json", "--depth=0"], cwd, opts.timeout)
        elif name == "multi-install" and result["exit"] == 0:
            result["listing"] = run([*prefix, "ls", "--all", "--json"], cwd, opts.timeout)
        if name == "pack" and result["exit"] == 0:
            result["archive"] = run([*prefix, "pack", "--json", "./project"], cwd, opts.timeout)
            archive = cwd / "sample-1.0.0.tgz"
            if archive.is_file():
                # Read only the synthetic archive, without extracting any paths.
                try:
                    with tarfile.open(archive, "r:gz") as stream:
                        result["members"] = {
                            item.name: {"mode": item.mode, "text": stream.extractfile(item).read().decode()}
                            for item in stream if item.isfile()
                        }
                    result["tar_sha256"] = hashlib.sha256(gzip.decompress(archive.read_bytes())).hexdigest()
                    result["tgz_sha256"] = sha256(archive)
                except (OSError, tarfile.TarError, UnicodeError, EOFError) as exc:
                    result["archive_error"] = str(exc)
        result["emit"] = {}
        for path in sorted(project.rglob("*")):
            key = str(path.relative_to(project))
            if path.is_symlink():
                result["emit"][key] = {"link": str(path.readlink())}
            elif path.suffix == ".tgz" and path.is_file():
                digest = base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()
                result["emit"][key] = {"sha256": sha256(path), "integrity": "sha512-" + digest}
            elif path.is_file():
                result["emit"][key] = path.read_text()
        return result


def reference_failure(name, result):
    if result["exit"] == 125:
        return "Landlock guard unavailable"
    exit_code = 1 if name in ("missing", "bad-field") else 0
    if result["status"] != "EXIT" or result["exit"] != exit_code:
        return "npm CLI did not reach its expected exit"
    out = result["stdout"]
    metadata = json.loads(result["emit"]["package.json"])
    if name == "version" and out.strip() != NPM:
        return "unexpected npm version"
    if name == "get" and json.loads(out) != {"name": "sample", "version": "1.0.0"}:
        return "package metadata was not read"
    if name == "set" and metadata.get("description") != "試験":
        return "package field was not set"
    if name == "delete" and "keywords" in metadata:
        return "package field was not deleted"
    if name == "bad-field" and "EUSAGE" not in result["stderr"]:
        return "invalid field did not produce a usage error"
    if name == "inventory" and json.loads(out).get("name") != "sample":
        return "project not found"
    if name == "missing" and "ELSPROBLEMS" not in result["stderr"]:
        return "missing dependency not detected"
    if name == "pack":
        record, = json.loads(out)
        if record["id"] != "sample@1.0.0" or record["entryCount"] != 2 or not record["integrity"]:
            return "unexpected dry-run package contents"
        if (result.get("archive", {}).get("exit") != 0 or not result.get("tar_sha256")
                or set(result.get("members", {})) != {"package/index.cjs", "package/package.json"}):
            return "archive contents missing"
    if name in ("install", "ci", "tarball"):
        child = result.get("generated", {})
        if child.get("exit") != 0 or child.get("stdout") != "42\n" or "package-lock.json" not in result["emit"]:
            return "local dependency not installed and run"
    if name == "tarball":
        outputs = result["emit"]
        archive = outputs.get("sample-lib-1.2.3.tgz", {})
        installed = outputs.get("node_modules/sample-lib/index.cjs")
        lock = json.loads(outputs["package-lock.json"])["packages"]["node_modules/sample-lib"]
        listing = result.get("listing", {})
        if not archive.get("integrity") or lock.get("integrity") != archive["integrity"]:
            return "local tarball integrity does not match the lockfile"
        if installed != outputs["vendor/index.cjs"] or listing.get("exit") != 0:
            return "local package was not extracted and listed"
        if json.loads(listing["stdout"])["dependencies"]["sample-lib"]["version"] != "1.2.3":
            return "installed package version mismatch"
    if name == "multi-install":
        child = result.get("generated", {})
        listing = result.get("listing", {})
        if (child.get("exit") != 0 or child.get("stdout") != '{"a":30,"b":"ok:v2"}\n'
                or "package-lock.json" not in result["emit"] or listing.get("exit") != 0):
            return "multi-package local dependencies not installed and run"
        deps = json.loads(listing["stdout"]).get("dependencies", {})
        if (deps.get("pkg-a", {}).get("version") != "1.0.0"
                or deps.get("pkg-b", {}).get("version") != "1.0.0"
                or "pkg-shared" not in listing["stdout"]):
            return "multi-package dependency tree mismatch"
    if name == "reinstall":
        initial = result.get("initial", {})
        child = result.get("generated", {})
        listing = result.get("listing", {})
        outputs = result["emit"]
        archive = outputs.get("sample-lib-1.1.0.tgz", {})
        lock = json.loads(outputs.get("package-lock.json", "{}")).get("packages", {}).get("node_modules/sample-lib", {})
        if initial.get("exit") != 0 or initial.get("stdout") != "v1\n":
            return "initial local tarball install did not run"
        if child.get("exit") != 0 or child.get("stdout") != "v2\n":
            return "upgraded local tarball did not run after reinstall"
        if not archive.get("integrity") or lock.get("integrity") != archive["integrity"]:
            return "reinstalled tarball integrity does not match the lockfile"
        if listing.get("exit") != 0 or json.loads(listing["stdout"])["dependencies"]["sample-lib"]["version"] != "1.1.0":
            return "reinstalled package version mismatch"
    if name == "uninstall":
        child = result.get("generated", {})
        listing = result.get("listing", {})
        if child.get("exit") != 0 or child.get("stdout") != "kept\n" or listing.get("exit") != 0:
            return "remaining dependency failed after uninstall"
        deps = json.loads(listing["stdout"]).get("dependencies", {})
        if (set(deps.keys()) != {"pkg-a"} or "pkg-b" in metadata.get("dependencies", {})
                or "node_modules/pkg-b" in result["emit"]):
            return "uninstalled dependency still present"


def normalized(name, result):
    item = comparable(result)
    for key in ("prepare", "archive", "archive_v1", "archive_v2", "clean_ci", "initial", "listing"):
        if key in result:
            item[key] = comparable(result[key])
    if "archive" in result:
        for key in ("tar_sha256", "tgz_sha256", "members"):
            item[key] = result.get(key)
    if name in ("install", "ci", "tarball", "multi-install", "reinstall", "uninstall"):
        for view in (item, *(item.get(k, {}) for k in ("prepare", "clean_ci", "listing"))):
            if "stdout" in view:
                view["stdout"] = view["stdout"].replace(result["cwd"], "<cwd>")
    return item


def compare(name, reference, candidate):
    problem = reference_failure(name, reference)
    if problem:
        return "NOT_RUN", problem
    if candidate["exit"] == 125:
        return "NOT_RUN", "Landlock guard unavailable"
    if candidate["status"] != "EXIT":
        return candidate["status"], "npm process did not exit normally"
    if "phase" in candidate:
        return "FAIL", candidate["phase"]
    for key in ("generated", "archive", "listing", "initial"):
        if key in candidate and candidate[key]["status"] != "EXIT":
            return candidate[key]["status"], key + " did not exit normally"
        if key in candidate and candidate[key]["exit"] != 0:
            return "FAIL", key + " exited with an error"
    if "archive_error" in candidate:
        return "FAIL", "invalid package archive"
    expected = normalized(name, reference)
    actual = normalized(name, candidate)
    changed = [k for k in sorted(expected.keys() | actual.keys()) if expected.get(k) != actual.get(k)]
    if not changed:
        return "PASS", ""
    if "ERR_NOT_IMPLEMENTED" in candidate["stderr"]:
        return "UNSUPPORTED", ", ".join(changed)
    return ("FAIL" if "exit" in changed else "DIFF"), ", ".join(changed)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, default=os.getenv("NODE26") or shutil.which("node"))
    parser.add_argument("--npm-root", type=Path, help="unpacked deps/npm instead of the source archive in .deps")
    parser.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    parser.add_argument("--timeout", type=float, default=30)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("cases", nargs="*", metavar="case", help=", ".join(CASES))
    opts = parser.parse_args()
    if not opts.node or set(opts.cases) - CASES.keys():
        parser.error("specify Node v26.15.0 and valid case names")
    opts.node, opts.runtime = opts.node.resolve(), opts.runtime.resolve()
    if not opts.runtime.is_file() or opts.runtime.samefile(opts.node):
        parser.error("build a separate candidate runtime")
    if subprocess.check_output([opts.node, "--version"], env=ENV, text=True).strip() != NODE:
        parser.error(f"reference must be Node.js {NODE}")
    report = {"mode": "native", "reference": {"version": NODE, "commit": COMMIT, "sha256": sha256(opts.node)},
              "runtime_sha256": sha256(opts.runtime), "npm_version": NPM, "npm_tree_sha256": NPM_TREE,
              "env": {**ENV, "TMPDIR": "<cwd>"},
              "normalization": "Install and ci JSON include absolute package paths. Substitute their temporary workspace in stdout.",
              "tests": []}
    with tempfile.TemporaryDirectory(prefix="node-mbt-npm-") as tmp:
        root = Path(tmp)
        if opts.npm_root:
            opts.npm_root = opts.npm_root.resolve()
        else:
            try:
                opts.npm_root = unpack_npm(root / "npm")
            except (OSError, ValueError, tarfile.TarError, EOFError) as exc:
                parser.error(f"cannot unpack {SOURCE}: {exc}")
            report["source"] = {"archive": str(SOURCE), "sha256": SOURCE_SHA256}
        if not (opts.npm_root / "bin/npm-cli.js").is_file() or any(p.is_symlink() for p in opts.npm_root.rglob("*")):
            parser.error("expected a Node source release with no symlinks under deps/npm")
        if tree_digest(opts.npm_root) != NPM_TREE:
            parser.error("npm directory hash differs from the official source release")
        report["guard"] = setup_guard(root)
        for name in opts.cases or CASES:
            files = contents(name)
            reference, candidate = None, None
            if report["guard"]["status"] == "PASS":
                reference = execute(root, opts, name, opts.node, files)
                candidate = execute(root, opts, name, opts.runtime, files)
                status, reason = compare(name, reference, candidate)
            else:
                status, reason = "NOT_RUN", "guard unavailable"
            row = {"name": "npm/" + name, "status": status, "reason": reason, "input": files,
                   "reference": reference, "candidate": candidate}
            report["tests"].append(row)
            print(f"{status:11} {row['name']} {reason}".rstrip(), flush=True)
    report["summary"] = dict(Counter(item["status"] for item in report["tests"]))
    if sha256(opts.runtime) != report["runtime_sha256"]:
        report["error"] = "runtime changed during run"
    opts.out.parent.mkdir(exist_ok=True, parents=True)
    opts.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(report["summary"])
    return int("error" in report or set(report["summary"]) != {"PASS"})


if __name__ == "__main__":
    raise SystemExit(main())
