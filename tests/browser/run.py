"""Compare a real browser's virtual files with an ordinary Node file entry."""
import argparse
from collections import Counter
import hashlib
import html
import http.server
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import tempfile
import threading
from urllib.parse import unquote

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
APP = runpy.run_path(str(HERE.parent / "apps/run.py"))
CASES = runpy.run_path(str(HERE.parent / "compare.py"))["CASES"]
ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "TZ": "UTC"}
PAGE = b"""<!DOCTYPE html><meta charset=utf-8><title>node.mbt</title>
<pre id="report"></pre><script src="/node-mbt.js"></script><script src="/client.js"></script>"""


def serve(files, resources, reads):
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *argv):
            pass

        def do_GET(self):
            if self.path in resources:
                content_type, data = resources[self.path]
            elif self.path.startswith("/source/") and unquote(self.path[8:]) in files:
                path = unquote(self.path[8:])
                data = files[path]
                reads.add(path)
                content_type = "text/plain"
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", content_type + "; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Security-Policy", "connect-src 'self'; object-src 'none'; frame-src 'none'; img-src 'none'")
            self.end_headers()
            self.wfile.write(data)
    return http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)


def scenarios(cwd, semver):
    path_entry = cwd / "path.cjs"
    shutil.copyfile(HERE.parent / "path/cases.cjs", path_entry)
    yield "path", path_entry, [], 0
    for name, files in CASES["commonjs"].items():
        if "__args__" in files:
            continue
        work = cwd / name
        for filename, source in files.items():
            path = work / filename
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_text(source)
        yield "cjs/" + name, work / next(iter(files)), [], 0
    sample = cwd / "shared.cjs"
    sample.write_text("""const {EventEmitter} = require('node:events')
const b = Buffer.from('hello 世界')
const out = []
const emitter = new EventEmitter()
emitter.once('byte', n => {out.push(n); b.subarray(1,3)[0]=65})
emitter.on('byte', n=>out.push(n+1))
emitter.emit('byte',b[0])
emitter.emit('byte',b[1])
process.nextTick(()=>console.log(out.join('-'),b.toString(),b.toString('hex')))
""")
    yield "events-buffer-tick", sample, [], 0
    (cwd / 'data/sub').mkdir(parents=True)
    (cwd / 'data/sub/values.json').write_text('{"value":42}')
    (cwd / 'data/文.txt').write_text('virtual 🌱')
    shutil.copyfile(HERE / "fixtures/files.cjs", cwd / "files.cjs")
    yield "async/files", cwd / "files.cjs", [], 0
    package = cwd / "node_modules/semver"
    shutil.copytree(semver, package)
    for case in APP["cases"](package, cwd / "node_modules"):
        if case.group == "semver":
            yield "semver/" + case.name, Path(case.args[0]), list(case.args[1:]), case.exit_code


def package_cases(cwd, modules, report):
    lock = HERE.parent / "apps/package-lock.json"
    installed = json.loads(lock.read_text())["packages"]
    report.update(package_lock_sha256=APP["sha256"](lock), packages={})
    for name in ("commander", "yaml", "react", "react-dom", "scheduler", "@vue/runtime-dom",
                 "@vue/runtime-core", "@vue/shared", "@vue/reactivity", "linkedom"):
        src = modules / name
        package = json.loads((src / "package.json").read_text())
        spec = installed["node_modules/" + name]
        if (package["name"], package["version"]) != (name, spec["version"]):
            raise RuntimeError("Locked package mismatch: " + name)
        report["packages"][name] = dict(version=package["version"], integrity=spec["integrity"])
        if name == "linkedom":
            # Only the reference CLI needs a DOM provider.
            continue
        dst = cwd / "node_modules" / name
        shutil.copytree(src, dst, ignore=shutil.ignore_patterns("node_modules"))
        report["packages"][name]["tree_sha256"] = APP["tree_digest"](dst)
    for name in ("commander", "yaml", "react", "vue"):
        shutil.copyfile(HERE / "fixtures" / (name + ".cjs"), cwd / (name + ".cjs"))
    (cwd / "sample.yaml").write_text(APP["DOC"])
    yield "commander/parse", cwd / "commander.cjs", ["-n", "3", "みかん"], 0
    yield "commander/help", cwd / "commander.cjs", ["--help"], 0
    yield "commander/invalid", cwd / "commander.cjs", ["--numberx"], 1
    yield "yaml/parse-and-dump", cwd / "yaml.cjs", ["3"], 0
    yield "ui/react", cwd / "react.cjs", ["21"], 0
    yield "ui/vue", cwd / "vue.cjs", ["17"], 0


def execute(options, work, report):
    browser, node = options.browser, options.node
    bundle = ROOT / "build/node-mbt.browser.js"
    version = subprocess.check_output([node, "--version"], text=True, env={}).strip()
    if version != APP["NODE"] or APP["tree_digest"](options.semver) != APP["SEMVER_TREE"]:
        raise RuntimeError("Node v26.15.0 with its original semver tree is required")
    report.update(reference=version, reference_sha256=APP["sha256"](node),
                  semver_tree_sha256=APP["SEMVER_TREE"], bundle_sha256=APP["sha256"](bundle),
                  moonbit_js_sha256=APP["sha256"](ROOT / "build/runtime.js"))
    cwd = work / "case"
    cwd.mkdir()
    plan, reference = [], {}
    cases = list(scenarios(cwd, options.semver))
    if options.modules:
        cases.extend(package_cases(cwd, options.modules, report))
    for name, entry, args, status in cases:
        ui = name.startswith("ui/")
        env = {"NODE_ENV":"production"} if ui else {}
        plan.append(dict(name=name, entry=str(entry), args=args, env=env, wait=ui or name.startswith("async/")))
        preload = ["--require", str(HERE / "fixtures/dom.cjs")] if ui else []
        if ui:
            env_node = dict(NODE_PATH=str(options.modules.resolve()))
        else:
            env_node = {}
        command = [str(node), *preload, str(entry), *args]
        p = subprocess.run(command, cwd=cwd, env={**APP["ENV"], "TMPDIR": str(work), **env, **env_node},
                           capture_output=True, text=True, timeout=12)
        reference[name] = dict(argv=command, cwd=str(cwd), exit=p.returncode, expected_exit=status,
                               env={**env, **env_node}, stdout=p.stdout, stderr=p.stderr)
    files = {str(p): p.read_bytes() for p in cwd.rglob("*") if p.is_file()}
    resources = {
        "/": ("text/html", PAGE), "/node-mbt.js": ("application/javascript", bundle.read_bytes()),
        "/client.js": ("application/javascript", (HERE / "client.js").read_bytes()),
        "/plan.json": ("application/json", json.dumps(dict(cases=plan, files=list(files), cwd=str(cwd))).encode()),
    }
    reads = set()
    server = serve(files, resources, reads)
    listener = threading.Thread(target=server.serve_forever, daemon=True)
    listener.start()
    url = f"http://127.0.0.1:{server.server_port}/"
    env = {**ENV, "TMPDIR": str(work), "XDG_CACHE_HOME": str(work / "cache"),
           "XDG_CONFIG_HOME": str(work / "config"), "XDG_DATA_HOME": str(work / "data")}
    command = [str(browser), "--headless", "--no-first-run", "--no-default-browser-check",
               "--disable-background-networking", "--disable-sync", "--disable-extensions",
               "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
               "--user-data-dir=" + str(work / "profile"), "--dump-dom", url]
    report["browser"] = dict(argv=command)
    try:
        p = subprocess.run(command, env=env, cwd=work, text=True, capture_output=True, timeout=70)
    finally:
        server.shutdown()
        listener.join()
        server.server_close()
    report["browser"].update(exit=p.returncode, stdout=p.stdout, stderr=p.stderr)
    report["files_served"] = {path: hashlib.sha256(files[path]).hexdigest() for path in sorted(reads)}
    pre = re.search(r'<pre id="report">(.*?)</pre>', p.stdout, re.S)
    if not pre or not pre[1] or p.returncode:
        report["status"] = "BROWSER_FAILED"
        return
    observed = json.loads(html.unescape(pre[1]))
    report["agent"] = observed.get("agent")
    report["node_absent"] = observed.get("before")
    report["error"] = observed.get("error")
    by_name = {x["name"]: x for x in observed["tests"]}
    for name, ref in reference.items():
        item = by_name.get(name, {})
        candidate = item.get("result", {})
        if ref["exit"] != ref["expected_exit"]:
            status = "REFERENCE_FAILED"
        elif not item:
            status = "NOT_RUN"
        elif not report["node_absent"] or not item["restored"]:
            status = "GLOBAL_LEAK"
        elif name.startswith("ui/") and item.get("clicks") != 1:
            status = "DOM_EVENT_FAILED"
        elif any(ref[k] != candidate[k] for k in ("exit", "stdout", "stderr")):
            status = "DIFF"
        else:
            status = "PASS"
        case = dict(name=name, status=status, reference=ref, browser=candidate)
        if name.startswith("ui/"):
            case["clicks"] = item.get("clicks")
            price = int(ref["argv"][-1])
            if status == "PASS" and json.loads(ref["stdout"]) != ["合計 " + str(price * n) for n in [2,3]] + [True,0]:
                case["status"] = "DOM_UPDATE_FAILED"
        if name == "path" and status == "PASS":
            case["observations"] = len(json.loads(ref["stdout"]))
        report["tests"].append(case)
    report["summary"] = dict(Counter(case["status"] for case in report["tests"]))
    report["status"] = "PASS" if report["summary"].get("PASS") == len(plan) and not report["error"] else "FAIL"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser", type=Path, default=shutil.which("google-chrome") or shutil.which("chromium"))
    parser.add_argument("--node", type=Path, default=os.getenv("NODE26", shutil.which("node")))
    parser.add_argument("--semver", type=Path)
    parser.add_argument("--modules", type=Path, help="Include locked unmodified CLI and DOM packages")
    parser.add_argument("--out", type=Path, required=True)
    options = parser.parse_args()
    options.node = options.node.resolve()
    options.semver = options.semver or options.node.parents[1] / "lib/node_modules/npm/node_modules/semver"
    report = dict(mode="browser", tests=[], status="NOT_RUN")
    try:
        if options.browser:
            with tempfile.TemporaryDirectory(prefix="node-mbt-browser-") as tmp:
                execute(options, Path(tmp), report)
    except subprocess.TimeoutExpired as e:
        report.update(status="TIMEOUT", error=str(e))
    except OSError as e:
        report.update(status="BLOCKED", error=str(e))
    finally:
        options.out.parent.mkdir(exist_ok=True, parents=True)
        options.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        print("browser", report["status"], report.get("summary", {}))
    return int(report["status"] != "PASS")


if __name__ == "__main__":
    raise SystemExit(main())
