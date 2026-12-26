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
REQUIRED_PHASES = {
    "pack": ("archive",),
    "install": ("generated",),
    "ci": ("prepare", "generated"),
    "tarball": ("archive", "prepare", "generated", "listing"),
    "multi-install": ("generated", "listing"),
    "reinstall": (
        "archive_v1",
        "prepare",
        "initial",
        "clean_ci",
        "after_clean_ci",
        "clean_ci_listing",
        "archive_v2",
        "generated",
        "listing",
    ),
    "uninstall": (
        "prepare",
        "prepare_listing",
        "generated",
        "listing",
        "removed_check",
    ),
}
REQUIRED_STATES = {
    "reinstall": ("clean_ci_state",),
    "uninstall": ("prepare_state",),
}
PHASE_KEYS = (
    "prepare",
    "prepare_listing",
    "archive",
    "archive_v1",
    "archive_v2",
    "clean_ci",
    "after_clean_ci",
    "clean_ci_listing",
    "initial",
    "listing",
    "generated",
    "removed_check",
)
CWD_STDOUT_PHASES = ("prepare", "prepare_listing", "clean_ci", "clean_ci_listing", "listing")
REMOVED_CHECK_SCRIPT = (
    "try {\n"
    "  require('pkg-b');\n"
    "  console.log('UNEXPECTED_RESOLVED');\n"
    "  process.exit(0);\n"
    "} catch (err) {\n"
    "  console.log(err && err.code ? err.code : String(err));\n"
    "  process.exit(1);\n"
    "}\n"
)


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


def tarball_digest(path):
    if not path.is_file():
        return None
    digest = base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()
    return {"sha256": sha256(path), "integrity": "sha512-" + digest}


def find_broken_symlinks(root):
    broken = []
    for path in sorted(root.rglob("*")):
        if path.is_symlink() and not path.exists():
            broken.append(str(path.relative_to(root)))
    return broken


def snapshot_reinstall_clean_ci(project):
    pkg_json = project / "package.json"
    lock_json = project / "package-lock.json"
    installed_pkg = project / "node_modules/sample-lib/package.json"
    installed_index = project / "node_modules/sample-lib/index.cjs"
    return {
        "package_json": pkg_json.read_text() if pkg_json.is_file() else None,
        "package_lock_json": lock_json.read_text() if lock_json.is_file() else None,
        "installed_package_json": installed_pkg.read_text() if installed_pkg.is_file() else None,
        "installed_index_cjs": installed_index.read_text() if installed_index.is_file() else None,
        "archive_v1": tarball_digest(project / "sample-lib-1.0.0.tgz"),
        "broken_symlinks": find_broken_symlinks(project),
    }


def snapshot_uninstall_prepare(project):
    pkg_json = project / "package.json"
    lock_json = project / "package-lock.json"
    node_modules = project / "node_modules"
    installed = []
    if node_modules.is_dir():
        installed = sorted(
            entry.name for entry in node_modules.iterdir()
            if not entry.name.startswith(".")
        )
    return {
        "package_json": pkg_json.read_text() if pkg_json.is_file() else None,
        "package_lock_json": lock_json.read_text() if lock_json.is_file() else None,
        "installed_packages": installed,
        "broken_symlinks": find_broken_symlinks(project),
    }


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
            if prior["status"] != "EXIT" or prior["exit"] != 0:
                return {**completed, **prior, "phase": phase}
            completed[phase] = prior
        if name == "reinstall":
            initial = run([*guard, project / "index.cjs"], cwd, opts.timeout)
            if initial["status"] != "EXIT" or initial["exit"] != 0:
                return {**completed, **initial, "phase": "initial"}
            completed["initial"] = initial
            shutil.rmtree(project / "node_modules")
            clean_ci = run([*prefix, "ci", "--json"], cwd, opts.timeout)
            if clean_ci["status"] != "EXIT" or clean_ci["exit"] != 0:
                return {**completed, **clean_ci, "phase": "clean_ci"}
            completed["clean_ci"] = clean_ci
            completed["clean_ci_state"] = snapshot_reinstall_clean_ci(project)
            after_clean_ci = run([*guard, project / "index.cjs"], cwd, opts.timeout)
            if after_clean_ci["status"] != "EXIT" or after_clean_ci["exit"] != 0:
                return {**completed, **after_clean_ci, "phase": "after_clean_ci"}
            completed["after_clean_ci"] = after_clean_ci
            clean_ci_listing = run([*prefix, "ls", "--json", "--depth=0"], cwd, opts.timeout)
            if clean_ci_listing["status"] != "EXIT" or clean_ci_listing["exit"] != 0:
                return {**completed, **clean_ci_listing, "phase": "clean_ci_listing"}
            completed["clean_ci_listing"] = clean_ci_listing
            (project / "vendor/package.json").write_text(
                '{"name":"sample-lib","version":"1.1.0","main":"index.cjs"}\n'
            )
            (project / "vendor/index.cjs").write_text("module.exports = 'v2';\n")
            pkg_meta = json.loads((project / "package.json").read_text())
            pkg_meta["dependencies"]["sample-lib"] = "file:sample-lib-1.1.0.tgz"
            (project / "package.json").write_text(json.dumps(pkg_meta, indent=2) + "\n")
            archive_v2 = run([*prefix, "pack", "--json", f"--pack-destination={project}", "./project/vendor"],
                             cwd, opts.timeout)
            if archive_v2["status"] != "EXIT" or archive_v2["exit"] != 0:
                return {**completed, **archive_v2, "phase": "archive_v2"}
            completed["archive_v2"] = archive_v2
        elif name == "uninstall":
            completed["prepare_state"] = snapshot_uninstall_prepare(project)
            prepare_listing = run([*prefix, "ls", "--json", "--depth=0"], cwd, opts.timeout)
            if prepare_listing["status"] != "EXIT" or prepare_listing["exit"] != 0:
                return {**completed, **prepare_listing, "phase": "prepare_listing"}
            completed["prepare_listing"] = prepare_listing
        result = run([*prefix, *CASES[name]], cwd, opts.timeout)
        result.update(completed)
        if name in ("install", "ci", "tarball", "multi-install", "reinstall", "uninstall") and result["status"] == "EXIT" and result["exit"] == 0:
            entry = "index.mjs" if name == "multi-install" else "index.cjs"
            result["generated"] = run([*guard, project / entry], cwd, opts.timeout)
        if name in ("tarball", "reinstall", "uninstall") and result["status"] == "EXIT" and result["exit"] == 0:
            result["listing"] = run([*prefix, "ls", "--json", "--depth=0"], cwd, opts.timeout)
        elif name == "multi-install" and result["status"] == "EXIT" and result["exit"] == 0:
            result["listing"] = run([*prefix, "ls", "--all", "--json"], cwd, opts.timeout)
        if name == "uninstall" and result["status"] == "EXIT" and result["exit"] == 0:
            probe = project / ".check-removed-pkg-b.cjs"
            probe.write_text(REMOVED_CHECK_SCRIPT)
            probe.chmod(0o644)
            try:
                result["removed_check"] = run([*guard, probe], cwd, opts.timeout)
            finally:
                probe.unlink(missing_ok=True)
        if name == "pack" and result["status"] == "EXIT" and result["exit"] == 0:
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
        result["broken_symlinks"] = find_broken_symlinks(project)
        result["emit"] = {}
        for path in sorted(project.rglob("*")):
            key = str(path.relative_to(project))
            if path.is_symlink():
                result["emit"][key] = {"link": str(path.readlink())}
            elif path.suffix == ".tgz" and path.is_file():
                result["emit"][key] = tarball_digest(path)
            elif path.is_file():
                result["emit"][key] = path.read_text()
        return result


def expected_phase_exit(phase):
    return 1 if phase == "removed_check" else 0


def parse_json_object(text, label):
    if not isinstance(text, str):
        raise ValueError(f"{label} is missing")
    data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError(f"{label} is not a JSON object")
    return data


def phase_problem(name, result):
    if not isinstance(result, dict):
        return "FAIL", "missing execution result"
    if result.get("exit") == 125:
        return "NOT_RUN", "Landlock guard unavailable"
    if "phase" in result:
        status = result.get("status", "FAIL")
        if status != "EXIT":
            return status, f"{result['phase']} did not exit normally"
        return "FAIL", result["phase"]
    status = result.get("status")
    if status != "EXIT":
        return status or "FAIL", "npm process did not exit normally"
    expected_code = 1 if name in ("missing", "bad-field") else 0
    if result.get("exit") != expected_code:
        return "FAIL", "npm CLI did not reach its expected exit"
    for phase in REQUIRED_PHASES.get(name, ()):
        step = result.get(phase)
        if not isinstance(step, dict):
            return "FAIL", f"missing {phase}"
        step_status = step.get("status")
        if step_status != "EXIT":
            return step_status or "FAIL", f"{phase} did not exit normally"
        if step.get("exit") != expected_phase_exit(phase):
            return "FAIL", f"{phase} exited with an error"
    for state_key in REQUIRED_STATES.get(name, ()):
        if not isinstance(result.get(state_key), dict):
            return "FAIL", f"missing {state_key}"
    if "archive_error" in result:
        return "FAIL", "invalid package archive"
    return None


def validate_case_invariants(name, result):
    outputs = result.get("emit")
    if not isinstance(outputs, dict) or "package.json" not in outputs:
        return "missing emitted package.json"
    out = result.get("stdout", "")
    metadata = parse_json_object(outputs["package.json"], "package.json")
    if name == "version" and out.strip() != NPM:
        return "unexpected npm version"
    if name == "get" and json.loads(out) != {"name": "sample", "version": "1.0.0"}:
        return "package metadata was not read"
    if name == "set" and metadata.get("description") != "試験":
        return "package field was not set"
    if name == "delete" and "keywords" in metadata:
        return "package field was not deleted"
    if name == "bad-field" and "EUSAGE" not in result.get("stderr", ""):
        return "invalid field did not produce a usage error"
    if name == "inventory" and parse_json_object(out, "inventory stdout").get("name") != "sample":
        return "project not found"
    if name == "missing" and "ELSPROBLEMS" not in result.get("stderr", ""):
        return "missing dependency not detected"
    if name == "pack":
        records = json.loads(out)
        if not isinstance(records, list) or len(records) != 1 or not isinstance(records[0], dict):
            return "unexpected dry-run package contents"
        record = records[0]
        if record.get("id") != "sample@1.0.0" or record.get("entryCount") != 2 or not record.get("integrity"):
            return "unexpected dry-run package contents"
        if (not result.get("tar_sha256")
                or set(result.get("members", {})) != {"package/index.cjs", "package/package.json"}):
            return "archive contents missing"
    if name in ("install", "ci", "tarball"):
        child = result["generated"]
        if child.get("stdout") != "42\n" or "package-lock.json" not in outputs:
            return "local dependency not installed and run"
    if name == "tarball":
        archive = outputs.get("sample-lib-1.2.3.tgz", {})
        installed = outputs.get("node_modules/sample-lib/index.cjs")
        lock_doc = parse_json_object(outputs.get("package-lock.json"), "package-lock.json")
        lock = lock_doc.get("packages", {}).get("node_modules/sample-lib", {})
        listing_doc = parse_json_object(result["listing"].get("stdout"), "tarball listing")
        if not isinstance(archive, dict) or not archive.get("integrity") or lock.get("integrity") != archive["integrity"]:
            return "local tarball integrity does not match the lockfile"
        if installed != outputs.get("vendor/index.cjs"):
            return "local package was not extracted and listed"
        if listing_doc.get("dependencies", {}).get("sample-lib", {}).get("version") != "1.2.3":
            return "installed package version mismatch"
    if name == "multi-install":
        child = result["generated"]
        if child.get("stdout") != '{"a":30,"b":"ok:v2"}\n' or "package-lock.json" not in outputs:
            return "multi-package local dependencies not installed and run"
        listing_doc = parse_json_object(result["listing"].get("stdout"), "multi-install listing")
        if listing_doc.get("problems"):
            return "multi-package dependency listing reported problems"
        deps = listing_doc.get("dependencies", {})
        pkg_a = deps.get("pkg-a")
        pkg_b = deps.get("pkg-b")
        if not isinstance(pkg_a, dict) or pkg_a.get("version") != "1.0.0":
            return "multi-package dependency tree missing pkg-a@1.0.0"
        if not isinstance(pkg_b, dict) or pkg_b.get("version") != "1.0.0":
            return "multi-package dependency tree missing pkg-b@1.0.0"
        edge_a = pkg_a.get("dependencies", {}).get("pkg-shared")
        edge_b = pkg_b.get("dependencies", {}).get("pkg-shared")
        if not isinstance(edge_a, dict) or edge_a.get("version") != "2.1.0":
            return "multi-package dependency tree missing pkg-a -> pkg-shared@2.1.0 edge"
        if not isinstance(edge_b, dict) or edge_b.get("version") != "2.1.0":
            return "multi-package dependency tree missing pkg-b -> pkg-shared@2.1.0 edge"
    if name == "reinstall":
        if result["initial"].get("stdout") != "v1\n":
            return "initial local tarball install did not output v1"
        if result["after_clean_ci"].get("stdout") != "v1\n":
            return "clean_ci did not restore runnable v1 dependency"
        if result["generated"].get("stdout") != "v2\n":
            return "upgraded local tarball did not output v2 after reinstall"
        ci_state = result["clean_ci_state"]
        if ci_state.get("broken_symlinks"):
            return "clean_ci left broken symlinks"
        ci_installed_pkg = parse_json_object(
            ci_state.get("installed_package_json"), "clean_ci installed package.json"
        )
        if ci_installed_pkg.get("version") != "1.0.0" or ci_state.get("installed_index_cjs") != "module.exports = 'v1';\n":
            return "clean_ci installed sample-lib does not match 1.0.0"
        ci_lock = parse_json_object(ci_state.get("package_lock_json"), "clean_ci package-lock.json")
        ci_lock_pkg = ci_lock.get("packages", {}).get("node_modules/sample-lib", {})
        ci_archive = ci_state.get("archive_v1")
        if (not isinstance(ci_archive, dict) or not ci_archive.get("integrity")
                or ci_lock_pkg.get("version") != "1.0.0"
                or ci_lock_pkg.get("integrity") != ci_archive["integrity"]):
            return "clean_ci lockfile version or integrity does not match sample-lib-1.0.0.tgz"
        ci_listing = parse_json_object(result["clean_ci_listing"].get("stdout"), "clean_ci listing")
        if ci_listing.get("dependencies", {}).get("sample-lib", {}).get("version") != "1.0.0":
            return "clean_ci listing version mismatch"
        if result.get("broken_symlinks"):
            return "reinstall left broken symlinks"
        final_installed_pkg = parse_json_object(
            outputs.get("node_modules/sample-lib/package.json"), "reinstalled package.json"
        )
        if (final_installed_pkg.get("version") != "1.1.0"
                or outputs.get("node_modules/sample-lib/index.cjs") != "module.exports = 'v2';\n"):
            return "reinstalled sample-lib does not match 1.1.0"
        archive_v2 = outputs.get("sample-lib-1.1.0.tgz", {})
        final_lock = parse_json_object(outputs.get("package-lock.json"), "reinstall package-lock.json")
        final_lock_pkg = final_lock.get("packages", {}).get("node_modules/sample-lib", {})
        if (not isinstance(archive_v2, dict) or not archive_v2.get("integrity")
                or final_lock_pkg.get("version") != "1.1.0"
                or final_lock_pkg.get("integrity") != archive_v2["integrity"]):
            return "reinstalled tarball version or integrity does not match sample-lib-1.1.0.tgz"
        final_listing = parse_json_object(result["listing"].get("stdout"), "reinstall listing")
        if final_listing.get("dependencies", {}).get("sample-lib", {}).get("version") != "1.1.0":
            return "reinstalled package version mismatch"
    if name == "uninstall":
        prep_state = result["prepare_state"]
        if prep_state.get("broken_symlinks"):
            return "prepare left broken symlinks"
        prep_pkg = parse_json_object(prep_state.get("package_json"), "prepare package.json")
        if set(prep_pkg.get("dependencies", {}).keys()) != {"pkg-a", "pkg-b"}:
            return "prepare package.json missing pkg-a or pkg-b"
        prep_lock = parse_json_object(prep_state.get("package_lock_json"), "prepare package-lock.json")
        prep_lock_pkgs = prep_lock.get("packages", {})
        prep_root_deps = prep_lock_pkgs.get("", {}).get("dependencies", {})
        if (set(prep_root_deps.keys()) != {"pkg-a", "pkg-b"}
                or "node_modules/pkg-a" not in prep_lock_pkgs
                or "node_modules/pkg-b" not in prep_lock_pkgs):
            return "prepare package-lock.json missing pkg-a or pkg-b"
        if not {"pkg-a", "pkg-b"} <= set(prep_state.get("installed_packages", [])):
            return "prepare did not install both pkg-a and pkg-b"
        prep_listing = parse_json_object(result["prepare_listing"].get("stdout"), "prepare listing")
        prep_ls_deps = prep_listing.get("dependencies", {})
        if (set(prep_ls_deps.keys()) != {"pkg-a", "pkg-b"}
                or prep_ls_deps.get("pkg-a", {}).get("version") != "1.0.0"
                or prep_ls_deps.get("pkg-b", {}).get("version") != "1.0.0"):
            return "prepare listing did not report both pkg-a and pkg-b"
        if set(metadata.get("dependencies", {}).keys()) != {"pkg-a"}:
            return "uninstalled dependency still present in package.json"
        lock_doc = parse_json_object(outputs.get("package-lock.json"), "uninstall package-lock.json")
        lock_pkgs = lock_doc.get("packages", {})
        root_deps = lock_pkgs.get("", {}).get("dependencies", {})
        if set(root_deps.keys()) != {"pkg-a"}:
            return "uninstalled dependency still present in package-lock.json root dependencies"
        if ("node_modules/pkg-a" not in lock_pkgs
                or "node_modules/pkg-b" in lock_pkgs
                or "packages/pkg-b" in lock_pkgs):
            return "uninstalled dependency still present in package-lock.json packages"
        listing_doc = parse_json_object(result["listing"].get("stdout"), "uninstall listing")
        ls_deps = listing_doc.get("dependencies", {})
        if set(ls_deps.keys()) != {"pkg-a"} or ls_deps.get("pkg-a", {}).get("version") != "1.0.0":
            return "uninstalled dependency still present in ls output"
        if ("node_modules/pkg-a" not in outputs
                or any(k == "node_modules/pkg-b" or k.startswith("node_modules/pkg-b/") for k in outputs)):
            return "uninstalled dependency files still present under node_modules"
        if result.get("broken_symlinks"):
            return "uninstall left broken symlinks"
        if result["generated"].get("stdout") != "kept\n":
            return "remaining dependency pkg-a failed after uninstall"
        if result["removed_check"].get("stdout", "").strip() != "MODULE_NOT_FOUND":
            return "uninstalled dependency pkg-b did not fail with MODULE_NOT_FOUND"
    return None


def reference_failure(name, result):
    problem = phase_problem(name, result)
    if problem:
        return problem[1]
    try:
        return validate_case_invariants(name, result)
    except (json.JSONDecodeError, KeyError, TypeError, ValueError) as exc:
        return f"malformed reference output: {exc}"


def normalized(name, result):
    item = comparable(result)
    for key in PHASE_KEYS:
        if key in result and isinstance(result[key], dict):
            item[key] = comparable(result[key])
    for key in ("clean_ci_state", "prepare_state", "broken_symlinks"):
        if key in result:
            item[key] = result[key]
    if "archive" in result:
        for key in ("tar_sha256", "tgz_sha256", "members"):
            item[key] = result.get(key)
    if name in ("install", "ci", "tarball", "multi-install", "reinstall", "uninstall"):
        cwd = result.get("cwd", "")
        if cwd:
            for view in (item, *(item.get(k, {}) for k in CWD_STDOUT_PHASES)):
                if isinstance(view, dict) and isinstance(view.get("stdout"), str):
                    view["stdout"] = view["stdout"].replace(cwd, "<cwd>")
    return item


def compare(name, reference, candidate):
    problem = reference_failure(name, reference)
    if problem:
        return "NOT_RUN", problem
    cand_phase = phase_problem(name, candidate)
    if cand_phase:
        return cand_phase
    try:
        invariant_error = validate_case_invariants(name, candidate)
    except (json.JSONDecodeError, KeyError, TypeError, ValueError) as exc:
        return "FAIL", f"malformed candidate output: {exc}"
    if invariant_error:
        return "FAIL", invariant_error
    expected = normalized(name, reference)
    actual = normalized(name, candidate)
    changed = [k for k in sorted(expected.keys() | actual.keys()) if expected.get(k) != actual.get(k)]
    if not changed:
        return "PASS", ""
    stderr_parts = [candidate.get("stderr", "")]
    for key in PHASE_KEYS:
        step = candidate.get(key)
        if isinstance(step, dict) and isinstance(step.get("stderr"), str):
            stderr_parts.append(step["stderr"])
    if "ERR_NOT_IMPLEMENTED" in "\n".join(stderr_parts):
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
              "normalization": "Install, ci, and ls JSON include absolute package paths. Substitute only their temporary workspace (<cwd>) in stdout.",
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
            ref_problem = None
            if report["guard"]["status"] == "PASS":
                reference = execute(root, opts, name, opts.node, files)
                candidate = execute(root, opts, name, opts.runtime, files)
                ref_problem = reference_failure(name, reference)
                status, reason = compare(name, reference, candidate)
            else:
                status, reason = "NOT_RUN", "guard unavailable"
            row = {"name": "npm/" + name, "status": status, "reason": reason,
                   "reference_status": "FAIL" if ref_problem else ("PASS" if reference is not None else "NOT_RUN"),
                   "reference_reason": ref_problem,
                   "input": files, "reference": reference, "candidate": candidate}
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
