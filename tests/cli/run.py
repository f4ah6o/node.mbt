"""Compare actual loaders and the process-isolated test command on fixed inputs."""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
STEPS = {
    "pre.cjs": """globalThis.steps = ['require',process.argv[1].endsWith('main.cjs'),process.argv[2]]
require('node:fs').writeFileSync('effect.txt','first')""",
    "pre.mjs": """await new Promise(r => setTimeout(r, 1))
globalThis.steps.push('import',import.meta.main)
import { appendFile } from 'node:fs/promises'
await appendFile('effect.txt',' second')""",
    "next.mjs": "globalThis.steps.push('last')",
    "main.cjs": "console.log(JSON.stringify(steps),JSON.stringify(process.execArgv))"
}
CONDITIONS = {
    "node_modules/which/package.json": json.dumps({"exports":{
        "dev":{"import":"./dev.mjs","require":"./dev.cjs"},
        "node-addons":"./addon.cjs", "default":"./base.cjs"}}),
    "node_modules/which/dev.mjs":"export default 8",
    "node_modules/which/dev.cjs":"module.exports=9",
    "node_modules/which/addon.cjs":"module.exports=10",
    "node_modules/which/base.cjs":"module.exports=11",
    "main.mjs": """import { createRequire } from 'node:module'
import value from 'which'
console.log(value, createRequire(import.meta.url)('which'))"""
}
SUITE = """const {test} = require('node:test')
test('first', t=>t.assert.ok(true))
test('second', async()=>{await new Promise(r=>setImmediate(r))})
test.skip('later', ()=>{throw new Error('must skip')})
"""
MODULE = """import test from 'node:test'
import { writeFile } from 'node:fs/promises'
test('module', async()=>{await writeFile('effect.txt','done')})
"""
DISCOVER = {
    "a.test.cjs":SUITE,
    "sub/test/shared.mjs":MODULE,
    "node_modules/ignore/test.cjs":"throw new Error('incorrect discovery')",
    "sub/other.js":"throw new Error('incorrect discovery')",
}
EXTERNAL = {
    "launch.cjs": """console.log(module === require.main, module.id, process.argv.length, process.execArgv)
require('node:fs').writeFileSync('effect.txt', 'external')""",
    "launch.mjs": """import { createRequire } from 'node:module'
const req = createRequire(import.meta.url)
console.log('start', import.meta.main, process.mainModule?.id, req.main?.id, req.cache[import.meta.filename]?.id)
await Promise.resolve()
console.log('end', import.meta.main)""",
    "wrapper.cjs": "console.log('before', require('node:module')._load('./launch.mjs', undefined, true))",
}
ISOLATION = """const options = require('internal/options')
console.log(options.getOptionValue('--test-isolation'))
options.refreshOptions()
console.log(options.getOptionValue('--test-isolation'))"""
CASES = [
    ("test-isolation-default", ["--expose-internals", "-e", ISOLATION], {}, 0),
    ("test-isolation-option", ["--test-isolation=none", "--expose-internals", "-e", ISOLATION], {}, 0),
    ("external-cjs", ["-i", "-e", "console.log('unreachable')"], EXTERNAL, 0,
     {"NODE_REPL_EXTERNAL_MODULE": "./launch.cjs"}),
    ("external-module", ["--interactive"], EXTERNAL, 0, {"NODE_REPL_EXTERNAL_MODULE": "./launch.mjs"}),
    ("external-input-type", ["-i", "--input-type=module"], EXTERNAL, 0,
     {"NODE_REPL_EXTERNAL_MODULE": "./launch.cjs"}),
    ("external-ignored", ["-p", "3+8"], EXTERNAL, 0, {"NODE_REPL_EXTERNAL_MODULE": "./launch.cjs"}),
    ("load-main-module", ["wrapper.cjs"], EXTERNAL, 0),
    ("preload", ["--import", "./pre.mjs", "-r","./pre.cjs","--import=./next.mjs","main.cjs","x"], STEPS, 0),
    ("require", ["--require=./pre.cjs","main.cjs","y"], STEPS, 0),
    ("conditions", ["-C","dev","main.mjs"], CONDITIONS, 0),
    ("conditions-default", ["--no-addons","main.mjs"], CONDITIONS, 0),
    ("eval", ["--input-type=module","--conditions=dev","-e","console.log((await import('which')).default)"],CONDITIONS,0),
    ("heap-ceiling", ["--max-old-space-size=64", "heap.js"], {"heap.js": """
const h = require('node:v8').getHeapStatistics()
console.log(h.total_heap_size >= h.used_heap_size, h.heap_size_limit >= 64*1024*1024,
  h.heap_size_limit < 256*1024*1024, h.total_available_size >= 0)
"""}, 0),
    ("expose-gc", ["--expose-gc", "collector.js"], {"collector.js": """
const a = {}; a.loop = a
console.log(typeof gc, gc(), gc.length)
gc({execution:'async'}).then(()=>console.log(a === a.loop))
"""}, 0),
    ("test-cjs", ["--test", "a.test.cjs"], {"a.test.cjs":SUITE}, 0),
    ("test-esm", ["--test", "sub/test/shared.mjs"], DISCOVER, 0),
    ("test-discovery", ["--test"], DISCOVER, 0),
    ("test-inprocess", ["--test", "--test-isolation=none"], DISCOVER, 0),
    ("test-glob", ["--test","**/*.test.cjs"], DISCOVER, 0),
    ("test-tap", ["--test", "--test-reporter=tap","--test-name-pattern=first","a.test.cjs"], DISCOVER, 0),
    ("test-skip", ["--test", "--test-skip-pattern", "/^SECOND$/i", "a.test.cjs"], DISCOVER, 0),
    ("test-dot", ["--test", "--test-concurrency=1", "--test-reporter=dot"], DISCOVER, 0),
    ("test-plain", ["--test","simple.js"], {"simple.js":"require('node:assert').ok(true)"}, 0),
    ("test-empty", ["--test"], {"ignored.js":"throw new Error('not a test')"}, 0),
    ("test-missing", ["--test","absent.cjs"], {"ignored.js":"throw 5"}, 1),
    ("test-hooks", ["--test", "runner.cjs", "mocks.cjs"], {
        name:(HERE.parent/"utilities"/name).read_text() for name in ("runner.cjs","mocks.cjs")}, 0),
]


def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def execute(binary, args, sources, folder, extra_env=None):
    folder.mkdir(parents=True, exist_ok=True)
    for filename, text in sources.items():
        file = folder / filename
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)
    argv = [str(binary), *args]
    env = {"PATH":"/nonexistent", "LANG":"C.UTF-8", "NODE_DISABLE_COMPILE_CACHE":"1", "TZ":"UTC", "TMPDIR":str(folder)}
    if extra_env:
        env.update(extra_env)
    try:
        result = subprocess.run(argv, cwd=folder, env=env, capture_output=True, text=True,
                                stdin=subprocess.DEVNULL, timeout=20)
        code, out, err = result.returncode, result.stdout, result.stderr
    except subprocess.TimeoutExpired as e:
        code, out, err = None, (e.stdout or b"").decode(), (e.stderr or b"").decode()
    files = {str(file.relative_to(folder)):sha(file) for file in folder.rglob("*") if file.is_file()}
    return dict(argv=argv, cwd=str(folder), env=env, stdout=out, stderr=err, exit=code, files=files)


def normalized(out):
    out = re.sub(r"^( *(?:ℹ |# |  )duration_ms[: ]+) *[\d.]+$", r"\1<time>", out, flags=re.MULTILINE)
    return re.sub(r"^( *[✔✖﹣⚠] .*) \([\d.]+ms\)(?= # |$)", r"\1 (<time>ms)", out, flags=re.MULTILINE)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--node", type=Path, required=True)
    parser.add_argument("--runtime", type=Path, default=ROOT/"dist/node-mbt")
    parser.add_argument("--out", type=Path, required=True)
    opts = parser.parse_args()
    node, runtime = opts.node.resolve(), opts.runtime.resolve()
    if node.samefile(runtime) or subprocess.check_output([node,"--version"], env={}).strip() != b"v26.15.0":
        parser.error("Use standalone and Node.js v26.15.0")
    tests = []
    for name, args, files, expected, *environment in CASES:
        with tempfile.TemporaryDirectory(prefix="node-mbt-cli-") as directory:
            work = Path(directory) / "cwd"
            reference = execute(node, args, files, work, *environment)
            shutil.rmtree(work)
            actual = execute(runtime, args, files, work, *environment)
        different = [k for k in ("files","exit","stderr") if reference[k] != actual[k]]
        if normalized(reference["stdout"]) != normalized(actual["stdout"]):
            different.append("stdout")
        status = ("REFERENCE_FAILED" if reference["exit"] != expected else "TIMEOUT" if actual["exit"] is None
                  else "CRASH" if actual["exit"] < 0 else "DIFF" if different else "PASS")
        if name == "test-cjs" and "first" not in reference["stdout"]:
            status = "REFERENCE_FAILED"
        print(status, "cli/" + name, *different, flush=True)
        tests.append(dict(name=name, args=args, inputs=files, expect_exit=expected, reference=reference,
                          candidate=actual, status=status, differences=different))
    summary = Counter(t["status"] for t in tests)
    opts.out.parent.mkdir(exist_ok=True,parents=True)
    opts.out.write_text(json.dumps(dict(reference="v26.15.0", reference_sha256=sha(node), runtime_sha256=sha(runtime),
                                         normalization="Node test reporter elapsed times only",
                                         summary=summary, tests=tests),indent=2,ensure_ascii=False)+"\n")
    return int(summary["PASS"] != len(tests))


if __name__ == "__main__":
    raise SystemExit(main())
