"""Small offline differential cases. Each pair runs in the same fresh directory."""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
CASES = {
    "commonjs": {
        "relative": {
            "main.cjs": """console.log(require('./a'), require('./b'), require('./json'))
console.log(require('./deep').answer, require('./lib').answer, require('./conf.json').key)
console.log(require.main === module, module.id, require.resolve('./json').endsWith('/json.json'))
console.log(require('node:path') === require('path'), require('./a') === require('./a'))
""",
            "a/index.js": "module.exports = require('./item')",
            "a/item.js": "module.exports = 'left'",
            "b/index.js": "module.exports = require('./item')",
            "b/item.js": "module.exports = 'right'",
            "json.json": '"json"',
            "conf.json": '{"key":"ok"}',
            "deep/package.json": '{"main":"entry"}',
            "deep/entry/index.js": 'exports.answer = 42',
            "lib.js": "exports.answer = 24"
        },
        "lookup": {
            "main.cjs": """console.log(require('bag'), require('bag/core'), require('./sub'))
console.log(require('@local/color'), require('map'), require('map/x/foo'))
try { require('map/private') } catch (e) { console.log(e.code) }
try { require('missing-lib') } catch (e) { console.log(e.code, e.requireStack.length) }
""",
            "sub/index.js": "module.exports = require('bag')",
            "node_modules/bag/index.js": "module.exports = 'outer'",
            "node_modules/bag/core.json": "123",
            "sub/node_modules/bag/index.js": "module.exports = 'inner'",
            "node_modules/@local/color/index.js": "module.exports = 'green'",
            "node_modules/map/package.json": json.dumps({"exports": {
                ".": {"import": "./entry.mjs", "require": "./entry.cjs"}, "./x/*": "./lib/*.js"}}),
            "node_modules/map/entry.cjs": "module.exports='require'",
            "node_modules/map/lib/foo.js": "module.exports = 'subpath'"
        },
        "cycle-retry": {
            "main.cjs": """const a = require('./a')
console.log(a.done, a.partial, a === require('./a'))
try { require('./retry') } catch (e) { console.log(e.message) }
console.log(Object.hasOwn(require.cache, require.resolve('./retry')))
console.log(require('./retry'), require('./retry'), globalThis.runs)
console.log(module.children.filter(m => m.filename.endsWith('retry.js')).length)
""",
            "a.js": "exports.done=false;exports.partial=require('./b').partial;exports.done=true",
            "b.js": "exports.partial=require('./a').done",
            "retry.js": "globalThis.runs=(globalThis.runs||0)+1;if(runs===1)throw new Error('again');module.exports=runs"
        },
        "argv": {
            "main.cjs": """#!/usr/bin/env node
console.log(process.env.TEST_VALUE, process.cwd() === __dirname)
console.log(process.argv[1] === __filename, JSON.stringify(process.argv.slice(2)))
console.error('diagnostic')
process.exitCode = 23
""",
            "__args__": ["alpha", "β", "two words", "-f"], "__code__": 23
        }
    }
}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_sources(cwd, files):
    for filename, content in files.items():
        if filename.startswith("__"):
            continue
        dest = cwd / filename
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(content, encoding="utf-8")


def execute(binary, cwd, files):
    entry = next(iter(files))
    argv = [str(binary), entry, *files.get("__args__", [])]
    env = {"TEST_VALUE": "dummy", "PATH": "/nonexistent", "LANG": "C.UTF-8",
           "TZ": "UTC", "TMPDIR": str(cwd), "NODE_DISABLE_COMPILE_CACHE": "1"}
    try:
        result = subprocess.run(argv, cwd=cwd, env=env, text=True, input=files.get("__stdin__", ""),
                                capture_output=True, timeout=8)
        status = "CRASH" if result.returncode < 0 else "EXIT"
        code, out, err = result.returncode, result.stdout, result.stderr
    except subprocess.TimeoutExpired as ex:
        status, code = "TIMEOUT", None
        out, err = (ex.stdout or b"").decode(), (ex.stderr or b"").decode()
    effects = {str(f.relative_to(cwd)): digest(f) for f in cwd.rglob("*")
               if f.is_file() and str(f.relative_to(cwd)) not in files}
    return {"argv": argv, "cwd": str(cwd), "state": status, "exit": code,
            "stdout": out, "stderr": err, "effects": effects}


def compare_case(name, files, reference, candidate):
    with tempfile.TemporaryDirectory(prefix="node-mbt-case-") as tmp:
        work = Path(tmp) / "case"
        write_sources(work, files)
        left = execute(reference, work, files)
        shutil.rmtree(work)
        write_sources(work, files)
        right = execute(candidate, work, files)
    fields = ["exit", "stdout", "stderr", "effects"]
    mismatches = [key for key in fields if left[key] != right[key]]
    if left["state"] != "EXIT" or left["exit"] != files.get("__code__", 0):
        status = "REFERENCE_FAILED"
    elif right["state"] != "EXIT":
        status = right["state"]
    elif mismatches:
        status = "DIFF"
    else:
        status = "PASS"
    print(status, name, *mismatches)
    if status != "PASS":
        print("reference:", left["stdout"][:300], left["stderr"][:500])
        print("candidate:", right["stdout"][:300], right["stderr"][:500])
    return {"name": name, "status": status, "differing": mismatches, "files": files,
            "reference": left, "candidate": right}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--node", default=shutil.which("node"), type=Path)
    parser.add_argument("--runtime", default=ROOT / "dist/node-mbt", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("groups", nargs="*")
    opts = parser.parse_args()
    node = opts.node.resolve()
    binary = opts.runtime.resolve()
    version = subprocess.check_output([node, "--version"], text=True, env={}).strip()
    if version != "v26.15.0":
        parser.error("set --node to the Node v26.15.0 binary (got " + version + ")")
    runs = [compare_case(group + "/" + name, files, node, binary)
            for group in opts.groups or CASES for name, files in CASES[group].items()]
    summary = Counter(case["status"] for case in runs)
    print(summary)
    if opts.out:
        opts.out.parent.mkdir(parents=True, exist_ok=True)
        opts.out.write_text(json.dumps({"reference": version, "runtime_sha256": digest(binary),
                                       "summary": summary, "tests": runs}, ensure_ascii=False, indent=2) + "\n")
    return int(summary["PASS"] != len(runs))


if __name__ == "__main__":
    raise SystemExit(main())
