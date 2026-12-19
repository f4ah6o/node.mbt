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


CASES["esm"] = {
    "relative-importers": {
        "main.mjs": """import {a} from './a/load.mjs'
import {b} from './b/load.mjs'
import path, { basename } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const require = createRequire(import.meta.url)
console.log(a,b,basename(import.meta.filename), import.meta.main)
console.log(fileURLToPath(import.meta.url) === import.meta.filename)
console.log(import.meta.resolve('./a/item.js') === new URL('./a/item.js', import.meta.url).href)
console.log(require('path') === path, require('./legacy.cjs').x)
""",
        "package.json": '{"type":"module"}',
        "a/load.mjs": "import value from './item.js'; export const a = value",
        "a/item.js": "export default 'A'",
        "b/load.mjs": "export const b = (await import('./item.js')).default",
        "b/item.js": "export default 'B'",
        "legacy.cjs": "exports.x = 123"
    },
    "conditional": {
        "main.js": """import mapped from '#mapped'
import lib from 'dual'
import {name} from 'dual/other'
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
console.log(mapped, lib, name, require('dual'), require('dual/other').name)
for (const spec of ['dual/private','./missing.js','./dir']) {
  try { await import(spec) } catch (e) { console.log(e.code) }
}
""",
        "package.json": '{"type":"module","imports":{"#mapped":"./map.js"}}',
        "map.js": "export default 'internal'",
        "node_modules/dual/package.json": json.dumps({
            "type": "module", "exports": {".": {"node": {"import": "./esm.js", "require": "./cjs.cjs"}},
                                           "./other": "./other.cjs"}}),
        "node_modules/dual/esm.js": "export default 'esm'",
        "node_modules/dual/cjs.cjs": "module.exports = 'commonjs'",
        "node_modules/dual/other.cjs": "exports.name = 'both'",
        "dir/index.js": "export default 42"
    },
    "identity": {
        "main.mjs": """import lib, { x } from './thing.cjs'
import { count, inc } from './counter.mjs'
import * as ns from './counter.mjs'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
inc()
console.log(count, ns.count, (await import('./counter.mjs')).count)
console.log(x, lib === require('./thing.cjs'), (await import('./thing.cjs')).default === lib)
const loaded = require('./counter.mjs')
loaded.inc()
console.log(count, loaded.count, require('./counter.mjs') === loaded)
console.log((await import('./counter.mjs?another')).count)
""",
        "thing.cjs": "exports.x = 8; exports.self = exports",
        "counter.mjs": "export let count = 0; export function inc() { count++ }"
    },
    "json": {
        "main.mjs": """import data from './conf.json' with { type: 'json' }
const more = await import('./conf.json', { with: {type:'json'} })
console.log(data.x, data === more.default)
try { await import('./second.json') } catch (err) { console.log(err.code) }
""",
        "conf.json": '{"x":19}', "second.json": '{"y":12}'
    },
    "caught-import": {
        "main.mjs": """for (const id of ['./failure.mjs', './bad-syntax.mjs', './missing.mjs']) {
  try { await import(id) } catch (e) { console.log(e.name, e.code ?? 'js') }
}
console.log('after')
""",
        "failure.mjs": "throw new TypeError('probe')",
        "bad-syntax.mjs": "export const = 2"
    },
    "dynamic-from-cjs": {
        "main.cjs": """const load = require('./lib/loader')
Promise.all([load(), import('./item.mjs')]).then(([a,b])=>console.log(a.default,b.default))
""",
        "lib/loader.js": "module.exports = new Function('return import(\\\"./item.mjs\\\")')",
        "lib/item.mjs": "export default 'nested'",
        "item.mjs": "export default 'root'"
    },
    "require-tla": {
        "main.cjs": """try { require('./middle.mjs') } catch (err) { console.log(err.code) }
console.log('evaluated:', !!globalThis.didRun)
import('./middle.mjs').then(m=>console.log(m.value))
""",
        "middle.mjs": "export { default as value } from './async.mjs'",
        "async.mjs": "globalThis.didRun=true;export default await Promise.resolve(42)"
    },
}
ORDER = """const log = []
process.nextTick(()=>{log.push('tick');Promise.resolve().then(()=>log.push('after-tick'))})
Promise.resolve().then(()=>{log.push('promise');process.nextTick(()=>log.push('after-promise'))})
queueMicrotask(()=>log.push('microtask'))
setImmediate(()=>{log.push('check');process.nextTick(()=>log.push('nested'))})
process.on('exit',()=>console.log(log.join(' ')))
"""
CASES["async"] = {
    "cjs-order": {"entry.cjs": ORDER},
    "esm-order": {"entry.mjs": ORDER},
    "esm-tla-order": {"entry.mjs": ORDER + "\nawait Promise.resolve();\n"},
    "esm-nested-tla-order": {"entry.mjs": "import './child.mjs'", "child.mjs": ORDER + "\nawait 0\n"},
    "lifecycle": {"entry.cjs": """
const never = setTimeout(()=>console.log('cancelled'), 1)
clearTimeout(never)
const u = setTimeout(()=>console.log('too late'), 20000)
console.log(u.hasRef(), u.unref().hasRef(), u.ref().hasRef())
u.unref()
const cancelled = setImmediate(()=>console.log('immediate'))
clearImmediate(cancelled)
let count = 0
const repeat = setInterval(()=>{ if(++count === 3) clearInterval(repeat) }, 2)
process.once('beforeExit', c=>{console.log('before', c, count); setTimeout(()=>console.log('restarted'), 1)})
process.on('exit', c=>console.log('exit', c, count))
process.exitCode=4
""", "__code__": 4},
    "fs-batch": {
        "run.cjs": """const fs = require('node:fs')
const { readFile, writeFile } = require('node:fs/promises')
const bytes = Buffer.from([0, 255, 254, 128, 10])
const slice=bytes.subarray(1,3)
slice[1]=231
let callbacks=0
writeFile('bytes.bin',bytes).then(()=>Promise.all([...Array(32)].map(async(_,i)=>{
  try {return (await readFile(i%2?'bytes.bin':'missing')).toString('hex')}
  catch(e) {return e.code}
}))).then(records=> {
  console.log(records.length, records[0], records[1], new Set(records).size)
  fs.readFile('missing',(err,data)=>{callbacks++;console.log(err.code, data === undefined)})
  fs.readFile('bytes.bin',(err,data)=>{callbacks++;if(err || !data.equals(bytes)) throw Error('bytes')})
})
process.on('exit',()=>console.log('callbacks',callbacks))
"""},
    "nested-jobs": {"run.cjs": """
const fs = require('node:fs')
const trace = []
fs.readFile('run.cjs', () => {
  process.nextTick(()=>trace.push('tick'))
  Promise.resolve().then(()=>trace.push('promise'))
  setTimeout(()=>trace.push('timer'),0)
  setImmediate(()=>trace.push('check'))
})
process.on('exit',()=>console.log(trace.join(' ')))
""" },
    "reject-and-handle": {"run.cjs": """
process.on('unhandledRejection', (reason, promise) => console.log(reason.message, promise instanceof Promise))
const a = Promise.reject(new Error('handled'))
process.nextTick(()=>a.catch(()=>console.log('caught')))
Promise.reject(new Error('reported'))
""" },
    "uncaught-handler": {"run.cjs": """
process.on('uncaughtException', (err, origin) => console.log('caught', err.message, origin))
setImmediate(()=>{throw new Error('async')})
setImmediate(()=>console.log('after'))
""" },
    "promised-timeout": {"run.mjs": """
import { setTimeout as wait, setImmediate as check } from 'node:timers/promises'
const ctrl = new AbortController()
const aborted = wait(10000,'later',{signal:ctrl.signal})
ctrl.abort()
try {await aborted} catch(e) { console.log(e.name,e.code) }
console.log(await check('check'), await wait(1,'ready'))
""" },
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
