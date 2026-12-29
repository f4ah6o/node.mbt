"""Small offline differential cases. Each pair runs in the same fresh directory."""
import argparse
from collections import Counter
import hashlib
import json
import runpy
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
    "cjs-default-getters": {
        "run.mjs": """import item from './library.cjs'
console.log(typeof item,globalThis.ran, item.visible)
console.log(item.lazy,globalThis.ran)
""",
        "library.cjs": """globalThis.ran = 0
module.exports = {visible:1,get lazy() {return ++globalThis.ran}}
"""
    },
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


CASES["child"] = {
    "sync": {"run.cjs": r"""
const {spawnSync, execFileSync, execSync} = require('node:child_process')
const script = "console.log(process.env.ITEM,process.argv[1],process.cwd().endsWith('src')); console.error('diagnostic');process.exitCode=3"
const result = spawnSync(process.execPath,['-e',script,'two words'], {encoding:'utf8',cwd:'src',env:{ITEM:'dummy'}})
console.log(result.status,result.signal,result.pid>0,JSON.stringify(result.output))
const copy = execFileSync('/bin/cat',[],{input:Buffer.alloc(256*1024, 0x87)})
console.log(copy.length,copy[copy.length-1])
console.log(execSync("printf '%s' sample",{encoding:'utf8'}))
""", "src/empty": ""},
    "failures": {"run.cjs": """
const cp = require('node:child_process')
const r=cp.spawnSync('./missing',['a'])
console.log(r.error.code,r.error.syscall,r.error.path,r.error.spawnargs[0],r.pid,r.status,r.signal,r.output)
try {cp.execFileSync(process.execPath,['-e',"console.log('fail');process.exitCode=4"],{encoding:'utf8'})}
catch(e){console.log(e.status, e.signal, e.stdout.trim())}
const overflow=cp.spawnSync('/bin/cat',[],{input:'x'.repeat(65536),maxBuffer:100})
console.log(overflow.error.code)
const timeout=cp.spawnSync(process.execPath,['-e','setInterval(()=>{},1000)'],{timeout:100})
console.log(timeout.error.code,timeout.signal)
"""},
    "async": {"run.cjs": """
const {spawn} = require('node:child_process')
const c=spawn(process.execPath,['child.js','α','b c'],{env:{FOO:'dummy'}})
const events=[]
let out='',err=''
c.on('spawn',()=>events.push('spawn'))
c.stdout.setEncoding('utf8').on('data',b=>out+=b)
c.stderr.on('data',b=>err+=b)
c.once('exit',(code,signal)=>events.push([code,signal]))
c.once('close',(code,signal)=>console.log(c.pid>0,code,signal,JSON.stringify(events),out.trim(),err.trim()))
c.stdin.write('first')
c.stdin.end('second')
""", "child.js": """
let input=''
process.stdin.setEncoding('utf8').on('data',data=>input+=data).on('end',()=>{
 console.log(process.argv.slice(2).join('|'),process.env.FOO,input)
 console.error('oops');process.exitCode=6
})
"""},
    "promisify": {"run.mjs": """
import {execFile,exec} from 'node:child_process'
import {promisify} from 'node:util'
const p=promisify(execFile)(process.execPath,['-e',"console.log('done');console.error('note')"])
console.log(p.child.pid>0,JSON.stringify(await p))
try {await promisify(exec)('printf fail; exit 7')} catch(e) {console.log(e.code,e.signal,e.stdout,e.stderr)}
try {await promisify(execFile)('./missing')} catch(e) {console.log(e.code,e.path,e.stdout,e.stderr)}
"""},
    "kill": {"run.cjs": """
const {spawn}=require('node:child_process')
const child=spawn(process.execPath,['-e',"console.log('ready');setInterval(()=>{},1000)"])
child.stdout.once('data',()=>console.log(child.kill('SIGTERM'),child.killed))
child.once('close',(code,sig)=>console.log(code,sig,child.kill('SIGTERM')))
"""},
    "pipes": {"run.cjs": """
const {spawn}=require('node:child_process')
const child=spawn('/bin/cat')
let count=0, mismatches=0
child.stdout.on('data',data=>{ count+=data.length;for (const b of data) if(b!==201) mismatches++ })
const block=Buffer.alloc(65536,201)
for(let i=0;i<16;++i)child.stdin.write(block)
child.stdin.end()
child.once('close',code=>console.log(code,count,mismatches))
"""},
    "options-validation": {"run.cjs": """
const {spawn, spawnSync, execFile, execFileSync} = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const fmtErr = e => e ? `${e.name}:${e.code ?? ''}` : 'none'
const childCode = marker => `require('node:fs').writeFileSync(${JSON.stringify(marker)},'1')`
const markers = []
const maxBufferCases = [
  ['undefined', undefined],
  ['zero', 0],
  ['positive', 1024],
  ['inf', Infinity],
  ['null', null],
  ['str', '1024'],
  ['bool', true],
  ['obj', {}],
  ['neg', -1],
  ['nan', NaN],
]
const signalCases = [
  ['null', null],
  ['num', 123],
  ['str', 'abort'],
  ['obj', {}],
]
const out = []

for (const [label, value] of maxBufferCases) {
  const marker = path.join(process.cwd(), `mb-ss-${label}.marker`)
  markers.push(marker)
  try {
    const r = spawnSync(process.execPath, ['-e', childCode(marker)], { maxBuffer: value, stdio: 'ignore' })
    out.push(`mb ss ${label} ran status=${r.status} err=${fmtErr(r.error)} spawned=${fs.existsSync(marker)}`)
  } catch (e) {
    out.push(`mb ss ${label} throw ${fmtErr(e)} spawned=${fs.existsSync(marker)}`)
  }
}

for (const [label, value] of [['null', null], ['str', '1024'], ['neg', -1], ['inf', Infinity]]) {
  const marker = path.join(process.cwd(), `mb-efs-${label}.marker`)
  markers.push(marker)
  try {
    execFileSync(process.execPath, ['-e', childCode(marker)], { maxBuffer: value, stdio: 'ignore' })
    out.push(`mb efs ${label} ran spawned=${fs.existsSync(marker)}`)
  } catch (e) {
    out.push(`mb efs ${label} throw ${fmtErr(e)} spawned=${fs.existsSync(marker)}`)
  }
}

async function runExecFileMB(label, value) {
  const marker = path.join(process.cwd(), `mb-ef-${label}.marker`)
  markers.push(marker)
  return await new Promise(resolve => {
    try {
      const child = execFile(process.execPath, ['-e', childCode(marker)], { maxBuffer: value }, err => {
        resolve(`mb ef ${label} ran err=${fmtErr(err)} spawned=${fs.existsSync(marker)}`)
      })
      if (!child) resolve(`mb ef ${label} nochild`)
    } catch (e) {
      resolve(`mb ef ${label} throw ${fmtErr(e)} spawned=${fs.existsSync(marker)}`)
    }
  })
}

async function runSignalCheck(apiName, fn, label, value) {
  const marker = path.join(process.cwd(), `sig-${apiName}-${label}.marker`)
  markers.push(marker)
  return await new Promise(resolve => {
    try {
      const child = fn(process.execPath, ['-e', childCode(marker)], { signal: value, stdio: 'ignore' })
      child.once('close', (code, sig) => {
        resolve(`sig ${apiName} ${label} ran code=${code} sig=${sig} spawned=${fs.existsSync(marker)}`)
      })
    } catch (e) {
      resolve(`sig ${apiName} ${label} throw ${fmtErr(e)} spawned=${fs.existsSync(marker)}`)
    }
  })
}

async function main() {
  try {
    for (const [label, value] of maxBufferCases) {
      out.push(await runExecFileMB(label, value))
    }
    for (const [label, value] of signalCases) {
      out.push(await runSignalCheck('spawn', spawn, label, value))
      out.push(await runSignalCheck('execFile', execFile, label, value))
    }
    // Post-error reuse: valid AbortSignal succeeds cleanly after invalid option errors.
    const okController = new AbortController()
    out.push(await runSignalCheck('spawn', spawn, 'valid_reuse', okController.signal))
    // spawn ignores maxBuffer in Node.js (only sync/execFile APIs validate it).
    const spawnMbMarker = path.join(process.cwd(), 'mb-spawn-ignore.marker')
    markers.push(spawnMbMarker)
    out.push(await new Promise(resolve => {
      const child = spawn(process.execPath, ['-e', childCode(spawnMbMarker)], { maxBuffer: 'ignored', stdio: 'ignore' })
      child.once('close', code => resolve(`mb spawn ignored code=${code} spawned=${fs.existsSync(spawnMbMarker)}`))
    }))
  } finally {
    for (const m of markers) fs.rmSync(m, { force: true })
  }
  for (const line of out) console.log(line)
}

main().catch(err => { console.error(err); process.exit(1) })
"""},
    "abort": {"run.cjs": """
const {spawn}=require('node:child_process')
const controller=new AbortController()
const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{signal:controller.signal,stdio:'ignore'})
child.on('error',e=>console.log(e.name,e.code,e.cause.message))
child.once('spawn',()=>controller.abort(new Error('cancel')))
child.once('close',(code,sig)=>console.log(code,sig,child.stdout,child.stdin))
"""},
    "abort-lifecycle": {"run.cjs": """
const {spawn, execFile} = require('node:child_process')
const {promisify} = require('node:util')
const events = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const execFileAsync = promisify(execFile)
const fmtErr = e => e ? `${e.name}:${e.code ?? ''}` : 'none'
const liveChildren = new Set()
const markers = []
const reclaim = () => {
  for (const c of liveChildren) { try { c.kill('SIGKILL') } catch {} }
  liveChildren.clear()
}
const watchdog = setTimeout(() => {
  reclaim()
  console.error('WATCHDOG_TIMEOUT')
  process.exit(2)
}, 10000)
watchdog.unref()

function waitSpawnAbort(opts, trigger) {
  return new Promise(resolve => {
    const errors = []
    let spawned = false
    const c = spawn(process.execPath, ['-e', "console.log('ready');setInterval(()=>{},1000)"], opts)
    liveChildren.add(c)
    c.on('spawn', () => { spawned = true })
    c.on('error', e => errors.push(`${e.name}:${e.code}:${e.cause instanceof Error ? e.cause.name + ':' + e.cause.message : String(e.cause)}`))
    if (trigger === 'ready') {
      c.stdout.once('data', () => opts._onReady())
    }
    c.once('close', (code, sig) => {
      liveChildren.delete(c)
      resolve({ spawned, errors, code, sig, killed: c.killed })
    })
  })
}

async function main() {
  const out = []
  try {
    // A01: running spawn aborted mid-flight with Error reason
    {
      const ac = new AbortController()
      const r = await waitSpawnAbort({ signal: ac.signal, _onReady: () => ac.abort(new Error('stop-a01')) }, 'ready')
      out.push(`A01 spawned=${r.spawned} errs=${r.errors.join('|')} code=${r.code} sig=${r.sig} killed=${r.killed} listeners=${events.getEventListeners(ac.signal, 'abort').length}`)
    }
    // A02: already-aborted signal passed to spawn & execFile
    {
      const sig = AbortSignal.abort(new Error('pre-a02'))
      const r = await waitSpawnAbort({ signal: sig }, 'none')
      out.push(`A02-spawn errs=${r.errors.join('|')} code=${r.code} sig=${r.sig} killed=${r.killed}`)
      const ef = await new Promise(resolve => {
        let calls = 0
        execFile(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: sig }, err => {
          calls++
          resolve(`calls=${calls} err=${fmtErr(err)} cause=${err?.cause?.message}`)
        })
      })
      out.push(`A02-execFile ${ef}`)
    }
    // A03: custom killSignal (string and numeric)
    {
      const ac1 = new AbortController()
      const r1 = await waitSpawnAbort({ signal: ac1.signal, killSignal: 'SIGKILL', _onReady: () => ac1.abort('ks-str') }, 'ready')
      out.push(`A03-str errs=${r1.errors.join('|')} sig=${r1.sig} killed=${r1.killed}`)
      const ac2 = new AbortController()
      const r2 = await waitSpawnAbort({ signal: ac2.signal, killSignal: 9, _onReady: () => ac2.abort('ks-num') }, 'ready')
      out.push(`A03-num errs=${r2.errors.join('|')} sig=${r2.sig} killed=${r2.killed}`)
    }
    // A03: cancellation directly from the spawn event, before any data.
    {
      const ac = new AbortController();
      const errors = [];
      const result = await new Promise(resolve => {
        const c = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: ac.signal, stdio:'ignore' });
        liveChildren.add(c);
        c.on('error', err => errors.push(fmtErr(err)));
        c.once('spawn', () => ac.abort('spawn-event'));
        c.once('close', (code, sig) => { liveChildren.delete(c); resolve({ code, sig, errors, killed:c.killed }); });
      });
      out.push(`A03-spawn-event ${JSON.stringify(result)} listeners=${events.getEventListeners(ac.signal, 'abort').length}`);
    }
    // A04: execFile callback + promisify aborted mid-flight
    {
      const ac1 = new AbortController()
      const cbRes = await new Promise(resolve => {
        let calls = 0
        const c = execFile(process.execPath, ['-e', "console.log('ready');setInterval(()=>{},1000)"], { signal: ac1.signal }, (err, stdout, stderr) => {
          calls++
          resolve(`calls=${calls} err=${fmtErr(err)} cause=${err?.cause?.message} out=${stdout.trim()} errOut=${stderr.trim()}`)
        })
        c.stdout.once('data', () => ac1.abort(new Error('ef-cb')))
      })
      out.push(`A04-cb ${cbRes}`)
      const ac2 = new AbortController()
      const p = execFileAsync(process.execPath, ['-e', "console.log('ready');setInterval(()=>{},1000)"], { signal: ac2.signal })
      p.child.stdout.once('data', () => ac2.abort(new Error('ef-prom')))
      try {
        await p
        out.push('A04-prom unexpected-resolve')
      } catch (e) {
        out.push(`A04-prom err=${fmtErr(e)} cause=${e.cause?.message} out=${e.stdout.trim()}`)
      }
    }
    // A05: abort after natural exit emits no error
    {
      const ac = new AbortController()
      const errors = []
      const res = await new Promise(resolve => {
        const c = spawn(process.execPath, ['-e', 'process.exit(0)'], { signal: ac.signal, stdio: 'ignore' })
        c.on('error', e => errors.push(fmtErr(e)))
        c.once('close', (code, sig) => {
          ac.abort(new Error('too-late'))
          setImmediate(() => resolve(`code=${code} sig=${sig} errs=${errors.length} listeners=${events.getEventListeners(ac.signal, 'abort').length}`))
        })
      })
      out.push(`A05 ${res}`)
    }
    // A06: repeated abort() calls emit only once
    {
      const ac = new AbortController()
      const r = await waitSpawnAbort({
        signal: ac.signal,
        _onReady: () => { ac.abort('first'); ac.abort('second') },
      }, 'ready')
      out.push(`A06 count=${r.errors.length} errs=${r.errors.join('|')} sig=${r.sig}`)
    }
    // A07: already-aborted signal + nonexistent binary (ENOENT vs ABORT_ERR priority)
    {
      const sig = AbortSignal.abort(new Error('pre-a07'))
      const res = await new Promise(resolve => {
        const errs = []
        const c = spawn('./definitely-missing-r11-bin', [], { signal: sig, stdio: 'ignore' })
        c.on('error', e => errs.push(fmtErr(e)))
        c.once('close', (code, s) => resolve(`errs=${errs.join('|')} code=${code} sig=${s}`))
      })
      out.push(`A07 ${res}`)
    }
    // A08 & A09: listener cleanup across 10 sequential spawns sharing one AbortController, then 11th aborted
    {
      const ac = new AbortController()
      for (let i = 0; i < 10; i++) {
        await new Promise(resolve => {
          const c = spawn(process.execPath, ['-e', ''], { signal: ac.signal, stdio: 'ignore' })
          c.once('close', resolve)
        })
      }
      const after10 = events.getEventListeners(ac.signal, 'abort').length
      const r = await waitSpawnAbort({ signal: ac.signal, _onReady: () => ac.abort('eleventh') }, 'ready')
      const afterAbort = events.getEventListeners(ac.signal, 'abort').length
      out.push(`A08-A09 after10=${after10} afterAbort=${afterAbort} errs=${r.errors.join('|')} sig=${r.sig}`)
    }
    // A10: AbortSignal.timeout
    {
      const sig = AbortSignal.timeout(50)
      const r = await waitSpawnAbort({ signal: sig }, 'none')
      out.push(`A10 errs=${r.errors.join('|')} sig=${r.sig} killed=${r.killed}`)
    }
    // A11: AbortSignal.any
    {
      const c1 = new AbortController()
      const c2 = new AbortController()
      const combined = AbortSignal.any([c1.signal, c2.signal])
      const r = await waitSpawnAbort({ signal: combined, _onReady: () => c2.abort('any-reason') }, 'ready')
      out.push(`A11 errs=${r.errors.join('|')} sig=${r.sig} killed=${r.killed}`)
    }
    // AC03 original matrix: normal, concurrent shared controller, replacement,
    // both timeout/abort orders, and callback count observed after close.
    {
      const ac = new AbortController();
      const r = await new Promise(resolve => {
        const errs = [];
        const c = spawn(process.execPath, ['-e', ''], { signal: ac.signal, stdio: 'ignore' });
        c.on('error', e => errs.push(fmtErr(e)));
        c.once('close', (code, sig) => resolve({ code, sig, errs, killed: c.killed }));
      });
      out.push(`A01-normal ${JSON.stringify(r)} listeners=${events.getEventListeners(ac.signal, 'abort').length}`);
    }
    for (const abortShared of [false, true]) {
      const ac = new AbortController();
      const ready = [], closed = [];
      const children = [];
      for (let i = 0; i < 10; i++) {
        const errors = [];
        const c = spawn(process.execPath, ['-e', "console.log('ready');process.stdin.resume();process.stdin.once('data',()=>process.exit(0))"], { signal: ac.signal });
        children.push(c);
        liveChildren.add(c);
        c.on('error', e => errors.push(fmtErr(e)));
        ready.push(new Promise(r => c.stdout.once('data', r)));
        closed.push(new Promise(r => c.once('close', (code, sig) => {
          liveChildren.delete(c); r({ code, sig, errors });
        })));
      }
      await Promise.all(ready);
      const registered = events.getEventListeners(ac.signal, 'abort').length;
      if (abortShared) ac.abort('shared');
      else for (const c of children) c.stdin.write('x');
      const results = await Promise.all(closed);
      out.push(`A08-A09 concurrent abort=${abortShared} registered=${registered} remaining=${events.getEventListeners(ac.signal, 'abort').length} ${JSON.stringify(results)}`);
    }
    {
      const old = new AbortController(); old.abort('previous');
      const fresh = new AbortController();
      const prior = await waitSpawnAbort({ signal: old.signal }, 'none');
      const next = await new Promise(resolve => {
        const c = spawn(process.execPath, ['-e', ''], { signal: fresh.signal, stdio: 'ignore' });
        c.once('close', (code, sig) => resolve({ code, sig, killed: c.killed }));
      });
      out.push(`A10 fresh prior=${prior.errors.length} next=${JSON.stringify(next)} listeners=${events.getEventListeners(fresh.signal, 'abort').length}`);
    }
    for (const abortFirst of [true, false]) {
      const ac = new AbortController();
      const errors = [];
      let callbacks = 0, callbackErr;
      const result = await new Promise(resolve => {
        const c = execFile(process.execPath, ['-e', "console.log('ready');setInterval(()=>{},1000)"],
          { signal: ac.signal, timeout: abortFirst ? 5000 : 30 }, err => {
            callbacks++; callbackErr = err?.code ?? null;
          });
        liveChildren.add(c);
        c.on('error', err => errors.push(fmtErr(err)));
        if (abortFirst) c.stdout.once('data', () => ac.abort('abort-before-timeout'));
        else c.once('exit', () => ac.abort('timeout-before-abort'));
        c.once('close', (code, sig) => {
          liveChildren.delete(c);
          setImmediate(() => resolve({ code, sig, errors, callbacks, callbackErr }));
        });
      });
      out.push(`A11 race abortFirst=${abortFirst} ${JSON.stringify(result)} listeners=${events.getEventListeners(ac.signal, 'abort').length}`);
    }
    // A12: invalid signal values throw ERR_INVALID_ARG_TYPE before spawn;
    // duck objects follow Node.js v26.15.0 validateAbortSignal ('aborted' in signal)
    for (const [label, val] of [
      ['null', null],
      ['num', 123],
      ['obj', {}],
    ]) {
      for (const [api, fn] of [['spawn', spawn], ['execFile', execFile]]) {
        const marker = path.join(process.cwd(), `a12-inv-${api}-${label}.marker`)
        markers.push(marker)
        try {
          const c = fn(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'1')`], { signal: val, stdio: 'ignore' })
          if (c) {
            liveChildren.add(c)
            await new Promise(resolve => {
              c.on('error', () => {})
              c.once('close', () => { liveChildren.delete(c); resolve() })
            })
          }
          out.push(`A12-inv ${api} ${label} unexpected-no-throw spawned=${fs.existsSync(marker)}`)
        } catch (e) {
          out.push(`A12-inv ${api} ${label} throw=${fmtErr(e)} spawned=${fs.existsSync(marker)}`)
        }
      }
    }
    // A12 valid duck signals: disposal must match actual registration and occur once.
    // Node registers on ENOENT without a later exit/disposal. The runtime avoids
    // registering on synchronous spawn failure; compare cleanup and error behavior.
    for (const [label, aborted, file] of [
      ['natural', false, process.execPath],
      ['pre-aborted', true, process.execPath],
      ['enoent', false, './definitely-missing-r11-bin'],
      ['pre-aborted-enoent', true, './definitely-missing-r11-bin'],
    ]) {
      let adds = 0, removes = 0, listener;
      const signal = { aborted, addEventListener(name, fn) { adds++; listener = fn },
        removeEventListener(name, fn) {
          removes++;
          if (removes > 1 || adds !== 1 || fn !== listener) throw Error('unmatched abort disposal');
        } };
      const r = await new Promise(resolve => {
        const errors = [];
        const c = spawn(file, ['-e', aborted ? 'setInterval(()=>{},1000)' : ''], { signal, stdio: 'ignore' });
        liveChildren.add(c);
        c.on('error', e => errors.push(fmtErr(e)));
        c.once('close', (code, sig) => {
          liveChildren.delete(c);
          resolve(`adds=${label.includes('enoent') ? 'not-compared' : adds} removes=${removes} code=${code} sig=${sig} errs=${errors.join('|')}`);
        });
      });
      out.push(`A12-disposal ${label} ${r}`);
    }
    // A12 duck objects: { aborted: false } throws TypeError (no code) on addEventListener;
    // { aborted: true } and { aborted: 'yes', addEventListener() {} } return ChildProcess and abort with ABORT_ERR
    for (const [api, fn] of [['spawn', spawn], ['execFile', execFile]]) {
      try {
        const c = fn(process.execPath, ['-e', ''], { signal: { aborted: false }, stdio: 'ignore' })
        if (c) {
          liveChildren.add(c)
          await new Promise(resolve => {
            c.on('error', () => {})
            c.once('close', () => { liveChildren.delete(c); resolve() })
          })
        }
        out.push(`A12 ${api} aborted-false unexpected-no-throw`)
      } catch (e) {
        out.push(`A12 ${api} aborted-false throw=${fmtErr(e)}`)
      }
    }
    for (const [label, val] of [
      ['aborted-true', { aborted: true }],
      ['bad-aborted', { aborted: 'yes', addEventListener() {} }],
    ]) {
      // spawn with duck aborted signal
      {
        const res = await new Promise(resolve => {
          const errs = []
          let c
          try {
            c = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: val, stdio: 'ignore' })
          } catch (e) {
            resolve(`throw=${fmtErr(e)}`)
            return
          }
          liveChildren.add(c)
          c.on('error', e => errs.push(fmtErr(e)))
          c.once('close', (code, sig) => {
            liveChildren.delete(c)
            resolve(`returned errs=${errs.join('|')} sig=${sig} killed=${c.killed}`)
          })
        })
        out.push(`A12 spawn ${label} ${res}`)
      }
      // execFile with duck aborted signal
      {
        const res = await new Promise(resolve => {
          let c
          try {
            c = execFile(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: val }, err => {
              if (c) liveChildren.delete(c)
              resolve(`returned err=${fmtErr(err)} killed=${c ? c.killed : false}`)
            })
            if (c) liveChildren.add(c)
          } catch (e) {
            resolve(`throw=${fmtErr(e)}`)
          }
        })
        out.push(`A12 execFile ${label} ${res}`)
      }
    }
  } finally {
    clearTimeout(watchdog)
    reclaim()
    for (const m of markers) fs.rmSync(m, { force: true })
  }
  for (const line of out) console.log(line)
}
main().catch(err => { console.error(err); process.exit(1) })
""", "__timeout__": 15},
    "timeout-validation": {"run.cjs": """
const {spawn, spawnSync} = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const cases = [
  ['undefined', undefined],
  ['null', null],
  ['zero', 0],
  ['nan', NaN],
  ['float', 1.5],
  ['inf', Infinity],
  ['int32_max', 2 ** 31 - 1],
  ['int32_overflow', 2 ** 31],
  ['uint32_max', 2 ** 32 - 1],
  ['uint32_overflow', 2 ** 32],
  ['max_safe_int', Number.MAX_SAFE_INTEGER],
  ['unsafe_int', Number.MAX_SAFE_INTEGER + 1],
  ['str', '100'],
  ['bool', true],
  ['obj', {}],
  ['neg', -1],
]
const clampedAsync = new Set(['int32_overflow', 'uint32_max', 'uint32_overflow', 'max_safe_int'])
const fmtErr = e => e ? `${e.name}:${e.code ?? ''}` : 'none'
const childCode = marker => `require('node:fs').writeFileSync(${JSON.stringify(marker)},'1')`
const markers = []
const liveChildren = new Set()
let activeWarnings = []
process.on('warning', w => { activeWarnings.push(w.name) })
const flushWarnings = async () => {
  await new Promise(resolve => setImmediate(resolve))
  const counts = new Map()
  for (const name of activeWarnings) counts.set(name, (counts.get(name) || 0) + 1)
  activeWarnings = []
  if (!counts.size) return 'none'
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}:${v}`).join(',')
}
const reclaimChildren = () => {
  for (const child of liveChildren) {
    try { child.kill('SIGKILL') } catch {}
  }
  liveChildren.clear()
}
const watchdog = setTimeout(() => {
  reclaimChildren()
  console.error('WATCHDOG_TIMEOUT')
  process.exit(2)
}, 10000)
watchdog.unref()

async function runSyncCase(label, cmd, args, timeout) {
  const marker = path.join(process.cwd(), `sync-${label}.marker`)
  markers.push(marker)
  const actualArgs = args ?? ['-e', childCode(marker)]
  let line
  try {
    const r = spawnSync(cmd ?? process.execPath, actualArgs, { timeout, stdio: 'ignore' })
    const warn = await flushWarnings()
    line = `ss ${label} ran status=${r.status} signal=${r.signal} err=${fmtErr(r.error)} spawned=${fs.existsSync(marker)} warn=${warn}`
  } catch (e) {
    const warn = await flushWarnings()
    line = `ss ${label} throw ${fmtErr(e)} spawned=${fs.existsSync(marker)} warn=${warn}`
  }
  return line
}

async function runAsyncCase(label, cmd, args, timeout) {
  const marker = path.join(process.cwd(), `async-${label}.marker`)
  markers.push(marker)
  const actualArgs = args ?? ['-e', childCode(marker)]
  return await new Promise(resolve => {
    let child
    try {
      child = spawn(cmd ?? process.execPath, actualArgs, { timeout, stdio: 'ignore' })
    } catch (e) {
      flushWarnings().then(warn => {
        resolve(`s ${label} throw ${fmtErr(e)} spawned=${fs.existsSync(marker)} warn=${warn}`)
      })
      return
    }
    liveChildren.add(child)
    let errInfo = 'none'
    child.on('error', e => { errInfo = fmtErr(e) })
    child.once('close', (code, signal) => {
      liveChildren.delete(child)
      flushWarnings().then(warn => {
        if (clampedAsync.has(label)) {
          // Values > INT32_MAX clamp async timer to 1ms, so child natural exit and
          // SIGTERM race; validate warning, no-error, and close outcome independently.
          const validClose = (code === 0 && signal === null) || (code === null && signal === 'SIGTERM')
          const outcome = validClose ? 'ok' : `unexpected(code=${code},signal=${signal})`
          resolve(`s ${label} ran close=${outcome} err=${errInfo} warn=${warn}`)
        } else {
          resolve(`s ${label} ran code=${code} signal=${signal} err=${errInfo} spawned=${fs.existsSync(marker)} warn=${warn}`)
        }
      })
    })
  })
}

const expectedLabels = [
  ...cases.map(([label]) => `ss:${label}`),
  'ss:runtime_enoent',
  ...cases.map(([label]) => `s:${label}`),
  's:runtime_enoent',
]
const completedLabels = []

async function main() {
  const out = []
  try {
    for (const [label, value] of cases) {
      out.push(await runSyncCase(label, null, null, value))
      completedLabels.push(`ss:${label}`)
    }
    out.push(await runSyncCase('runtime_enoent', './definitely-missing-executable', [], 0))
    completedLabels.push('ss:runtime_enoent')
    for (const [label, value] of cases) {
      out.push(await runAsyncCase(label, null, null, value))
      completedLabels.push(`s:${label}`)
    }
    out.push(await runAsyncCase('runtime_enoent', './definitely-missing-executable', [], 0))
    completedLabels.push('s:runtime_enoent')
  } finally {
    clearTimeout(watchdog)
    reclaimChildren()
    for (const m of markers) fs.rmSync(m, { force: true })
  }
  const missing = expectedLabels.filter(l => !completedLabels.includes(l))
  if (missing.length || completedLabels.length !== expectedLabels.length) {
    console.error('INCOMPLETE_LABELS', missing.join(','))
    process.exit(1)
  }
  for (const line of out) console.log(line)
  console.log('completed', completedLabels.length)
}

let finished = false
process.on('beforeExit', () => {
  if (!finished) {
    reclaimChildren()
    console.error('UNRESOLVED_PROMISE')
    process.exit(1)
  }
})
main().then(() => { finished = true }, err => {
  reclaimChildren()
  console.error(err)
  process.exit(1)
})
""", "__flags__": ["--no-warnings"], "__timeout__": 15},
    "maxbuffer-lifecycle": {"run.cjs": """
const {spawn, spawnSync, execFile, execFileSync} = require('node:child_process')
const fmtErr = e => e ? `${e.name}:${e.code ?? ''}` : 'none'
const runEF = (code, opts) => new Promise(resolve => {
  execFile(process.execPath, ['-e', code], opts, (err, stdout, stderr) => {
    resolve({ err, stdout, stderr })
  })
})
async function main() {
  const out = []
  // B01: execFile stdout exact boundary N vs N+1
  {
    const below = await runEF("process.stdout.write('a'.repeat(15))", { maxBuffer: 16 })
    const ok = await runEF("process.stdout.write('a'.repeat(16))", { maxBuffer: 16 })
    const ov = await runEF("process.stdout.write('a'.repeat(17))", { maxBuffer: 16 })
    out.push(`B01-below err=${fmtErr(below.err)} len=${below.stdout.length}`)
    out.push(`B01-ok err=${fmtErr(ok.err)} len=${ok.stdout.length}`)
    out.push(`B01-ov err=${fmtErr(ov.err)} len=${ov.stdout.length} text=${ov.stdout}`)
  }
  // B02: execFile stderr exact boundary N vs N+1
  {
    const ok = await runEF("process.stderr.write('e'.repeat(16))", { maxBuffer: 16 })
    const ov = await runEF("process.stderr.write('e'.repeat(17))", { maxBuffer: 16 })
    out.push(`B02-ok err=${fmtErr(ok.err)} len=${ok.stderr.length}`)
    out.push(`B02-ov err=${fmtErr(ov.err)} len=${ov.stderr.length} text=${ov.stderr}`)
  }
  // B03: execFile stdout + stderr independence & overflow separation
  {
    const belowBoth = await runEF("process.stdout.write('a'.repeat(15));process.stderr.write('e'.repeat(15))", { maxBuffer: 16 })
    const both = await runEF("process.stdout.write('a'.repeat(16));process.stderr.write('e'.repeat(16))", { maxBuffer: 16 })
    const outOv = await runEF("process.stderr.write('ok');process.stdout.write('a'.repeat(17))", { maxBuffer: 16 })
    const errOv = await runEF("process.stdout.write('ok');process.stderr.write('e'.repeat(17))", { maxBuffer: 16 })
    out.push(`B03-below err=${fmtErr(belowBoth.err)} out=${belowBoth.stdout.length} errLen=${belowBoth.stderr.length}`)
    out.push(`B03 err=${fmtErr(both.err)} out=${both.stdout.length} errLen=${both.stderr.length}`)
    out.push(`B03-outOv err=${fmtErr(outOv.err)} msgHasOut=${outOv.err?.message?.includes('stdout')}`)
    out.push(`B03-errOv err=${fmtErr(errOv.err)} msgHasErr=${errOv.err?.message?.includes('stderr')}`)
  }
  // B04: spawnSync stdout exact boundary N vs N+1
  {
    const ok = spawnSync(process.execPath, ['-e', "process.stdout.write('b'.repeat(32))"], { maxBuffer: 32, encoding: 'utf8' })
    const ov = spawnSync(process.execPath, ['-e', "process.stdout.write('b'.repeat(33));setInterval(()=>{},1000)"], { maxBuffer: 32, encoding: 'utf8' })
    out.push(`B04-ok err=${fmtErr(ok.error)} status=${ok.status} len=${ok.stdout.length}`)
    out.push(`B04-ov err=${fmtErr(ov.error)} status=${ov.status} sig=${ov.signal}`)
  }
  // B05: keep overflowing children alive until maxBuffer terminates them;
  // natural exit races would make signal null or SIGTERM nondeterministic.
  // spawnSync stderr overflow & execFileSync overflow
  {
    const ov = spawnSync(process.execPath, ['-e', "process.stderr.write('z'.repeat(33));setInterval(()=>{},1000)"], { maxBuffer: 32, encoding: 'utf8' })
    out.push(`B05-ss err=${fmtErr(ov.error)} status=${ov.status} sig=${ov.signal}`)
    try {
      execFileSync(process.execPath, ['-e', "process.stdout.write('z'.repeat(33));setInterval(()=>{},1000)"], { maxBuffer: 32, encoding: 'utf8' })
      out.push('B05-efs unexpected-ok')
    } catch (e) {
      out.push(`B05-efs throw=${fmtErr(e)} sig=${e.signal}`)
    }
  }
  // B06: execFile encoding:'buffer' multibyte UTF-8 truncation (Japanese + emoji)
  {
    const r = await runEF("process.stdout.write('あ'.repeat(10))", { maxBuffer: 10, encoding: 'buffer' })
    const em = await runEF("process.stdout.write('😀'.repeat(5))", { maxBuffer: 10, encoding: 'buffer' })
    out.push(`B06 err=${fmtErr(r.err)} isBuf=${Buffer.isBuffer(r.stdout)} bytes=${r.stdout.length}`)
    out.push(`B06-emoji err=${fmtErr(em.err)} isBuf=${Buffer.isBuffer(em.stdout)} bytes=${em.stdout.length}`)
  }
  // B07: execFile encoding:'utf8' multibyte UTF-8 (Japanese, emoji, split-chunk boundary)
  {
    const ok = await runEF("process.stdout.write('あ'.repeat(10))", { maxBuffer: 30, encoding: 'utf8' })
    const ov = await runEF("process.stdout.write('あ'.repeat(10))", { maxBuffer: 10, encoding: 'utf8' })
    const emOk = await runEF("process.stdout.write('😀'.repeat(5))", { maxBuffer: 20, encoding: 'utf8' })
    const emOv = await runEF("process.stdout.write('😀'.repeat(5))", { maxBuffer: 10, encoding: 'utf8' })
    // The child signals completion of the first fragment, then waits for
    // the parent before writing the second. No timing-sensitive fixed sleep.
    const split = maxBuffer => new Promise(resolve => {
      const overflow = maxBuffer < 4;
      const code = "process.stdout.write(Buffer.from([0xf0,0x9f]),()=>{process.stderr.write('r');process.stdin.once('data',()=>{process.stdout.write(Buffer.from([0x98,0x80]),()=>{if(" + !overflow + ")process.exit(0);else process.stdin.resume()})})})";
      const order = [];
      let callbacks = 0, result;
      const c = execFile(process.execPath, ['-e', code], { maxBuffer, encoding:'utf8' }, (err, stdout, stderr) => {
        callbacks++; order.push('callback'); result = { err, stdout, stderr };
      });
      c.stderr.once('data', () => c.stdin.write('go'));
      c.once('exit', () => order.push('exit'));
      c.once('close', (code, sig) => {
        order.push('close');
        setImmediate(() => resolve({ ...result, callbacks, code, sig, order }));
      });
    });
    const chunkRes = await split(4);
    const chunkOverflow = await split(3);
    out.push(`B07-ok err=${fmtErr(ok.err)} chars=${ok.stdout.length} bytes=${Buffer.byteLength(ok.stdout)}`)
    out.push(`B07-ov err=${fmtErr(ov.err)} value=${JSON.stringify(ov.stdout)} bytes=${Buffer.byteLength(ov.stdout)}`)
    out.push(`B07-emoji-ok err=${fmtErr(emOk.err)} eq=${emOk.stdout === '😀'.repeat(5)} bytes=${Buffer.byteLength(emOk.stdout)}`)
    out.push(`B07-emoji-ov err=${fmtErr(emOv.err)} value=${JSON.stringify(emOv.stdout)} bytes=${Buffer.byteLength(emOv.stdout)}`)
    out.push(`B07-chunk err=${fmtErr(chunkRes.err)} eq=${chunkRes.stdout === '😀'} bytes=${Buffer.byteLength(chunkRes.stdout)}`)
    out.push(`B07-split-ok calls=${chunkRes.callbacks} code=${chunkRes.code} sig=${chunkRes.sig} order=${chunkRes.order.join(',')}`)
    out.push(`B07-split-overflow err=${fmtErr(chunkOverflow.err)} value=${JSON.stringify(chunkOverflow.stdout)} bytes=${Buffer.byteLength(chunkOverflow.stdout)} calls=${chunkOverflow.callbacks} code=${chunkOverflow.code} sig=${chunkOverflow.sig} order=${chunkOverflow.order.join(',')}`)
  }
  // B07: exact decoded overflow on stderr and raw buffer/null encoding.
  {
    for (const [label, code, opts] of [
      ['stderr-jp', "process.stderr.write('あ'.repeat(10))", { maxBuffer: 10, encoding: 'utf8' }],
      ['stderr-emoji', "process.stderr.write('😀'.repeat(5))", { maxBuffer: 9, encoding: 'utf8' }],
      ['default', "process.stdout.write('あ'.repeat(10))", { maxBuffer: 10 }],
      ['null-buffer', "process.stdout.write('あ'.repeat(10))", { maxBuffer: 10, encoding: null }],
      ['explicit-buffer', "process.stderr.write('😀'.repeat(5))", { maxBuffer: 9, encoding: 'buffer' }],
      ['zero', "process.stdout.write('あ')", { maxBuffer: 0, encoding: 'utf8' }],
    ]) {
      const r = await runEF(code, opts)
      const describe = v => Buffer.isBuffer(v) ? `buffer:${v.toString('hex')}`
        : `string:${JSON.stringify(v)}:${Buffer.byteLength(v)}`
      out.push(`B07-exact ${label} err=${fmtErr(r.err)} stdout=${describe(r.stdout)} stderr=${describe(r.stderr)}`)
    }
  }
  // B08: spawnSync multibyte UTF-8 boundary (Japanese + emoji)
  {
    const ok = spawnSync(process.execPath, ['-e', "process.stdout.write('あ'.repeat(10))"], { maxBuffer: 30, encoding: 'utf8' })
    // Keep overflowing children alive until spawnSync enforces the limit,
    // as in B04/B05. Otherwise the signal races a natural exit.
    const ov = spawnSync(process.execPath, ['-e', "process.stdout.write('あ'.repeat(10));setInterval(()=>{},1000)"], { maxBuffer: 29, encoding: 'utf8' })
    const emOk = spawnSync(process.execPath, ['-e', "process.stdout.write('😀'.repeat(5))"], { maxBuffer: 20, encoding: 'utf8' })
    const emOv = spawnSync(process.execPath, ['-e', "process.stdout.write('😀'.repeat(5));setInterval(()=>{},1000)"], { maxBuffer: 19, encoding: 'utf8' })
    out.push(`B08-ok err=${fmtErr(ok.error)} chars=${ok.stdout.length}`)
    out.push(`B08-ov err=${fmtErr(ov.error)} sig=${ov.signal}`)
    out.push(`B08-emoji-ok err=${fmtErr(emOk.error)} eq=${emOk.stdout === '😀'.repeat(5)}`)
    out.push(`B08-emoji-ov err=${fmtErr(emOv.error)} sig=${emOv.signal}`)
  }
  // B09: maxBuffer: 0 with 0 bytes vs 1 byte (execFile enforces 0; spawnSync treats 0 as unlimited in Node v26.15.0)
  {
    const ef0 = await runEF('', { maxBuffer: 0 })
    const ef1 = await runEF("process.stdout.write('x')", { maxBuffer: 0 })
    const ss0 = spawnSync(process.execPath, ['-e', ''], { maxBuffer: 0, encoding: 'utf8' })
    const ss1 = spawnSync(process.execPath, ['-e', "process.stdout.write('x')"], { maxBuffer: 0, encoding: 'utf8' })
    out.push(`B09-ef0 err=${fmtErr(ef0.err)} len=${ef0.stdout.length}`)
    out.push(`B09-ef1 err=${fmtErr(ef1.err)} len=${ef1.stdout.length}`)
    out.push(`B09-ss0 err=${fmtErr(ss0.error)} status=${ss0.status}`)
    out.push(`B09-ss1 err=${fmtErr(ss1.error)} sig=${ss1.signal} out=${ss1.stdout}`)
  }
  // B10: maxBuffer: Infinity > 1 MiB
  {
    const size = 1024 * 1024 + 4096
    const ef = await runEF(`process.stdout.write('x'.repeat(${size}))`, { maxBuffer: Infinity, encoding: 'buffer' })
    const ss = spawnSync(process.execPath, ['-e', `process.stdout.write('x'.repeat(${size}))`], { maxBuffer: Infinity })
    out.push(`B10-ef err=${fmtErr(ef.err)} bytes=${ef.stdout.length}`)
    out.push(`B10-ss err=${fmtErr(ss.error)} status=${ss.status} bytes=${ss.stdout.length}`)
  }
  // B11: custom killSignal with maxBuffer overflow
  {
    const ss = spawnSync(process.execPath, ['-e', "process.stdout.write('x'.repeat(65536));setInterval(()=>{},1000)"], { maxBuffer: 16, killSignal: 'SIGKILL' })
    out.push(`B11 err=${fmtErr(ss.error)} sig=${ss.signal}`)
  }
  // B12: spawn ignores maxBuffer
  {
    const res = await new Promise(resolve => {
      let bytes = 0
      const c = spawn(process.execPath, ['-e', "process.stdout.write('y'.repeat(128))"], { maxBuffer: 10 })
      c.stdout.on('data', d => { bytes += d.length })
      c.once('close', (code, sig) => resolve(`code=${code} sig=${sig} bytes=${bytes}`))
    })
    out.push(`B12 ${res}`)
  }
  // B13: post-overflow reuse succeeds cleanly
  {
    const reuseEf = await runEF("process.stdout.write('recovered')", { maxBuffer: 64 })
    const reuseSs = spawnSync(process.execPath, ['-e', "process.stdout.write('recovered')"], { maxBuffer: 64, encoding: 'utf8' })
    out.push(`B13-reuse ef=${fmtErr(reuseEf.err)}:${reuseEf.stdout} ss=${fmtErr(reuseSs.error)}:${reuseSs.status}:${reuseSs.stdout}`)
  }
  for (const line of out) console.log(line)
}
main().catch(err => { console.error(err); process.exit(1) })
""", "__timeout__": 15},
    "endurance-reclamation": {"run.cjs": """
const {spawn, spawnSync, execFile} = require('node:child_process')
const events = require('node:events')
const fs = require('node:fs')
const countFds = () => {
  try { return fs.readdirSync('/proc/self/fd').length } catch { return -1 }
}
const pids = new Set()
const watchdog = setTimeout(() => {
  console.error('WATCHDOG_TIMEOUT')
  process.exit(2)
}, 25000)
watchdog.unref()

async function main() {
  // Warmup
  spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' })
  const fdStart = countFds()
  // Separate shared AbortController for normal spawns from ENOENT spawns so safe
  // reclamation (0 surviving PIDs, bounded FD delta, 0 normal listeners) is verified
  // independently of Node.js v26.15.0's ENOENT listener retention.
  const sharedNormal = new AbortController()
  const sharedEnoent = new AbortController()
  const counts = { normal: 0, abort: 0, maxBuffer: 0, enoent: 0, sync: 0 }

  for (let i = 0; i < 120; i++) {
    const kind = i % 5
    if (kind === 0) {
      await new Promise((resolve, reject) => {
        const c = spawn(process.execPath, ['-e', ''], { signal: sharedNormal.signal, stdio: 'ignore' })
        if (c.pid) pids.add(c.pid)
        c.on('error', reject)
        c.once('close', code => {
          if (code !== 0) reject(new Error('normal exit ' + code))
          else { counts.normal++; resolve() }
        })
      })
    } else if (kind === 1) {
      const ac = new AbortController()
      await new Promise(resolve => {
        let sawAbort = false
        const c = spawn(process.execPath, ['-e', "console.log('r');setInterval(()=>{},1000)"], { signal: ac.signal })
        if (c.pid) pids.add(c.pid)
        c.on('error', e => { if (e.code === 'ABORT_ERR') sawAbort = true })
        c.stdout.once('data', () => ac.abort('endurance'))
        c.once('close', () => { if (sawAbort) counts.abort++; resolve() })
      })
    } else if (kind === 2) {
      await new Promise(resolve => {
        const c = execFile(process.execPath, ['-e', "process.stdout.write('x'.repeat(256))"], { maxBuffer: 16 }, err => {
          if (err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') counts.maxBuffer++
          resolve()
        })
        if (c.pid) pids.add(c.pid)
      })
    } else if (kind === 3) {
      await new Promise(resolve => {
        let sawEnoent = false
        const c = spawn('./missing-endurance-r11', [], { signal: sharedEnoent.signal, stdio: 'ignore' })
        c.on('error', e => { if (e.code === 'ENOENT') sawEnoent = true })
        c.once('close', () => { if (sawEnoent) counts.enoent++; resolve() })
      })
    } else {
      const r = i % 2 === 0
        ? spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' })
        : spawnSync(process.execPath, ['-e', "process.stdout.write('x'.repeat(256))"], { maxBuffer: 16 })
      if (r.pid) pids.add(r.pid)
      if ((i % 2 === 0 && r.status === 0) || (i % 2 === 1 && r.error?.code === 'ENOBUFS')) counts.sync++
    }
  }

  clearTimeout(watchdog)
  let alive = 0
  for (const pid of pids) {
    try { process.kill(pid, 0); alive++ } catch (e) { if (e.code !== 'ESRCH') alive++ }
  }
  const fdEnd = countFds()
  const fdDeltaOk = fdStart < 0 || fdEnd < 0 || (fdEnd - fdStart <= 4)
  const sharedNormalListeners = events.getEventListeners(sharedNormal.signal, 'abort').length
  console.log(JSON.stringify({ counts, alive, fdDeltaOk, sharedNormalListeners }))
}
main().catch(err => { console.error(err); process.exit(1) })
""", "__timeout__": 30}
}


CASES["crypto"] = {
    "xof-defaults": {"run.cjs": """
const {hash, createHash} = require('node:crypto')
// Capture warning data without embedding the process-specific pid in stderr.
process.on('warning', w => console.log(w.name, w.code, w.message))
for (const algorithm of ['shake128','SHAKE-128','shake256','SHAKE-256','sha256']) {
  for (const outputLength of [undefined, 0, 17, 32, 64, null, -1, 1.5, '4', NaN]) {
    const options = {outputLength}
    for (const run of [
      () => hash(algorithm, 'abc', {...options,outputEncoding:'base64url'}),
      () => createHash(algorithm, options).update('ab').update('c').digest('base64url'),
      () => createHash(algorithm, options).update('abc').copy().digest('base64url')
    ]) {
      try { console.log(algorithm,outputLength,run()) }
      catch (e) { console.log(algorithm,outputLength,e.name,e.code) }
    }
  }
}
""", "__flags__": ["--no-warnings"]},
    "hash": {"run.cjs": """
const {createHash, hash, getHashes, createHmac} = require('node:crypto')
const input = Buffer.from([1,2,3,4,5]).subarray(1,4)
for (const algo of ['sha256','sha384','sha512','sha3-256']) {
 const h=createHash(algo).update(input)
 const branch=h.copy().update('branch')
 console.log(algo,getHashes().includes(algo),branch.digest('base64'),h.digest('hex') === hash(algo,input))
 try {h.update('again')} catch(e){console.log(e.code)}
}
const mac=createHmac('sha256',Buffer.from('dummy')).update('x').update(input)
console.log(mac.digest('base64url'),mac.digest('hex'))
console.log(createHash('shake256',{outputLength:21}).update('test').digest('hex'))
console.log(hash('sha256','value','buffer').length)
for (const f of [()=>createHash('no-such-hash'),()=>createHmac('no-such-hash','dummy')]) {
 try { f() } catch(e) {console.log(e.name,e.code)}
}
"""},
    "stream": {"run.mjs": """
import {Readable,Writable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {createHash} from 'node:crypto'
const output=[]
await pipeline(Readable.from(['aa','bb',Buffer.from('cc')]),createHash('sha256'),
 new Writable({write(data,encoding,cb){output.push(data);cb()}}))
console.log(Buffer.concat(output).toString('hex'))
"""},
    "web": {"run.mjs": """
import {subtle,webcrypto} from 'node:crypto'
console.log(webcrypto===globalThis.crypto,subtle===crypto.subtle,crypto instanceof Crypto)
for (const name of ['SHA-256', 'sha-384', 'SHA-512']) {
 const digest=await subtle.digest({name},new TextEncoder().encode('試験'))
 console.log(digest instanceof ArrayBuffer, Buffer.from(digest).toString('base64'))
}
try{await subtle.digest('SHA256',new Uint8Array(2))} catch(e){console.log(e.name)}
for(const a of [new Uint8Array(65537),new Float32Array(2)])
 try {crypto.getRandomValues(a)} catch(e){console.log(e.name)}
"""},
    "random": {"run.mjs": r"""
import {randomFillSync,randomFill,randomInt,randomUUID,randomBytes,timingSafeEqual} from 'node:crypto'
import {promisify} from 'node:util'
const data=Buffer.alloc(64)
console.log(randomFillSync(data,2,32)===data, data[1], data[34])
console.log((await promisify(randomFill)(data,4,45))===data)
console.log(randomBytes(0).byteLength,(await promisify(randomBytes)(5)).length)
console.log(timingSafeEqual(Buffer.from('same'),Buffer.from('same')),timingSafeEqual(data,Buffer.alloc(64)))
try {timingSafeEqual(Buffer.alloc(1),Buffer.alloc(2))} catch(e){console.log(e.name,e.code)}
const integers=[new Int8Array(9),new Uint8Array(3),new BigInt64Array(4),new Uint16Array(2)]
console.log(integers.every(x=>crypto.getRandomValues(x)===x))
const check=/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
console.log(check.test(randomUUID()),check.test(crypto.randomUUID()))
console.log(randomInt(1),randomInt(-1,0),(await promisify(randomInt)(1)))
for(const n of [-1,2**32])try {randomBytes(n)} catch(e){console.log(e.name,e.code)}
"""}
}


CASES["vm"] = {
    "code-generation": {"run.cjs": """
const vm=require('node:vm')
const c=vm.createContext({},{codeGeneration:{strings:false,wasm:false}})
console.log(vm.runInContext('(function(){return {item:42}})().item',c))
for(const source of ["eval('2+2')", "Function('return 3')()"]) {
 try {vm.runInContext(source,c)} catch(e){console.log(e.name,e.message)}
}
console.log(vm.runInContext('2+2',c))
"""},
    "realms": {"run.cjs": """
const vm = require('node:vm')
const ctx = {n:3, x:{field:9}, add:(a,b)=>a+b}
console.log(vm.createContext(ctx) === ctx,vm.isContext(ctx),vm.isContext({}))
console.log(vm.runInContext("let retained=10; var result=add(n,x.field); result",ctx),ctx.result)
ctx.n=8
console.log(vm.runInContext("retained+n",ctx),Object.hasOwn(ctx,'retained'))
const other=vm.runInContext("x.field++; [n,x.field,typeof process,typeof require]",ctx)
console.log(Array.isArray(other),other instanceof Array,JSON.stringify(other),ctx.x.field)
const sb={}
vm.runInNewContext("this.mark=7; this.me=this",sb)
console.log(sb.mark,sb.me===sb)
const a=vm.runInNewContext("new Uint16Array([1,2,3])")
console.log(ArrayBuffer.isView(a),a instanceof Uint16Array,a.length)
"""},
    "script": {"run.mjs": """
import {Script, createContext, runInThisContext, compileFunction} from 'node:vm'
const script=new Script('value += 3; value', {filename:'sample.js'})
const box=createContext({value:7})
console.log(script.runInContext(box),script.runInContext(box),box.value)
console.log(script.runInNewContext({value:1}),runInThisContext('Math.pow(2,8)'))
const fn=compileFunction('return x+value',['x'],{parsingContext:box})
console.log(fn.name,fn.length,fn(2))
try {new Script('const =')} catch(e){console.log(e.name)}
"""},
    "interrupt": {"run.cjs": """
const vm=require('vm')
const c=vm.createContext({seen:false})
try {vm.runInContext('seen=true;while(true){}',c,{timeout:30})}
catch(e){console.log(e.code,e.message)}
console.log(c.seen,vm.runInContext('2+2',c))
try {vm.runInNewContext('throw new RangeError("hi")')} catch(e){console.log(e.name,e.message,e instanceof RangeError)}
"""},
}


CASES["platform"] = {
    "report": {"run.cjs": r"""
process.report.excludeEnv=true
process.report.excludeNetwork=true
const {header, sharedObjects,environmentVariables,resourceUsage}=process.report.getReport()
console.log(header.processId===process.pid, header.nodejsVersion===process.version, header.wordSize,
            header.arch,header.platform,!!header.glibcVersionRuntime,!!header.glibcVersionCompiler)
console.log(header.networkInterfaces===undefined,environmentVariables===undefined,
            Array.isArray(sharedObjects),sharedObjects.some(s=>/libc\.so/.test(s)),resourceUsage.rss>0)
"""}
}
CASES["ipc"] = {
    "fork": {"run.cjs": """
const {fork} = require('node:child_process')
const child = fork('./sub.cjs', ['dummy'], {silent:true, env:{TEST_VALUE:'dummy'}})
let text = '', notices = 0, sent = 0
child.stdout.setEncoding('utf8').on('data',chunk=>text+=chunk)
child.once('disconnect',()=>notices++)
child.on('message',msg=>{
  console.log(JSON.stringify(msg))
  if (msg.done) child.disconnect()
})
child.on('close',(status,signal)=>{
  console.log('closed', status, signal, child.connected, notices, sent, text.trim())
})
console.log(child.connected,child.stdio.length,child.stdio[3] === null,
  child.send({request:'こんにちは'},e=>{if(e) throw e;sent++}))
""", "sub.cjs": """
process.once('message',msg=>{
  console.log('received',msg.request)
  process.send([process.argv[2],process.env.TEST_VALUE, process.connected,
                process.env.NODE_CHANNEL_FD === undefined, process.channel.fd, msg])
  process.send({done:true})
})
process.once('disconnect',()=>console.log('closed',process.connected))
"""},
    "fragmented": {"run.mjs": """
import { fork } from 'node:child_process'
const cp = fork(new URL('./child.mjs',import.meta.url), {silent:true})
const input='😀漢字'.repeat(60000)
let received=0
cp.on('message', msg=>{
  console.log('got', msg.data===input, msg.seq)
  if(++received===2) cp.send({done:true})
})
cp.on('close', (status,signal)=>console.log('closed',status,signal,cp.connected))
cp.send({seq:1,data:input})
cp.send({seq:2,data:input})
""", "child.mjs": """
process.on('message',msg=>{
  if(msg.done) process.disconnect()
  else process.send(msg)
})
"""},
    "spawn": {"run.cjs": """
const {spawn}=require('child_process')
const c = spawn(process.execPath,['./sub.cjs'],{stdio:['ignore','pipe','pipe','ipc']})
const replies=[]
c.on('message',x=>replies.push(x))
c.on('close',(code,sig)=>{
  console.log(JSON.stringify(replies),code,sig,c.connected)
  console.log(c.send(true,e=>console.log(e.code)))
})
for (const x of [true,42,'a\\nb',null,[1,2]]) c.send(x)
""","sub.cjs": """
let n=0
process.on('message',x=>{ process.send(x);if(++n===5) process.disconnect() })
"""},
    "validation": {"run.cjs": """
const {fork,spawnSync}=require('child_process')
for (const stdio of [['ignore','ignore','ignore'],['pipe','pipe','pipe','ipc','ipc']]){
  try{fork('./sub.cjs',{stdio})}catch(e){console.log(e.code)}
}
try{spawnSync(process.execPath,['./sub.cjs'],{stdio:['ignore','ignore','ignore','ipc']})}catch(e){console.log(e.code)}
const p=fork('./sub.cjs',{silent:true})
for (const msg of [undefined, 10n, Symbol(), ()=>0]) {
  try{p.send(msg)} catch(e){console.log(e.name,e.code)}
}
p.on('close',(code,signal)=>console.log(code,signal,p.connected))
""","sub.cjs":"process.exitCode=5"},
    "no-listeners": {"run.cjs": """
const {fork}=require('child_process')
const c=fork('./sub.cjs',{silent:true})
c.on('message', x=>console.log('message', x))
c.on('close', code=>console.log('close',code))
""","sub.cjs": "process.send('completed')"},
}


CASES["ipc"]["large-acknowledged"] = {
  **CASES["ipc"]["fragmented"],
  "run.mjs": """
import { fork } from 'node:child_process'
const cp = fork(new URL('./child.mjs',import.meta.url), {silent:true})
const input='😀漢字'.repeat(60000)
cp.on('message', msg=>console.log('got', msg.data===input, msg.seq))
cp.on('close', (status,signal)=>console.log('closed',status,signal,cp.connected))
cp.send({seq:1,data:input})
cp.send({seq:2,data:input})
""",
  "child.mjs": """process.on('message',msg=>{
    process.send(msg,err=>{
      if(err)throw err
      if(msg.seq===2)process.disconnect()
    })
  })"""
}
CASES["ipc"]["child-disconnect"] = {
  "run.cjs": CASES["ipc"]["fork"]["run.cjs"].replace("if (msg.done) child.disconnect()", ""),
  "sub.cjs": CASES["ipc"]["fork"]["sub.cjs"].replace("process.send({done:true})",
                                                   "process.send({done:true},()=>process.disconnect())")
}


CASES["intl"] = {
    "canonical": {"run.cjs": """
console.log(Intl.getCanonicalLocales(['en-us','iw','ja-jp','en-US']).join())
console.log(Intl.NumberFormat.supportedLocalesOf(['en','xx','de','ja']).join())
for(const tag of ['EN_us','invalid@x','','a','xx-x']) {
  try {console.log(new Intl.Locale(tag).toString())} catch (e){console.log(e.name)}
}
const loc=new Intl.Locale('ja-jp')
console.log(loc.language,loc.region,loc.baseName,loc.maximize().toString(),loc.minimize().toString())
console.log('i'.toLocaleUpperCase('tr'), 'I'.toLocaleLowerCase('tr'))
"""},
    "decimal": {"run.cjs": """
for (const [locale,opts] of [['en-US',{}],['fr-FR',{maximumFractionDigits:2}],['de-DE',{useGrouping:false}],
  ['en',{minimumIntegerDigits:3,signDisplay:'always'}],['ja-JP',{style:'percent'}],
  ['en',{maximumSignificantDigits:3}],['de',{minimumFractionDigits:1,roundingMode:'halfEven'}]]) {
  const f=Intl.NumberFormat(locale,opts)
  console.log([1000.125,1.5,0,-0,-9.999,0.005,NaN,Infinity].map(f.format).join('|'))
}
console.log((1234567890123456789012345n).toLocaleString('de'))
console.log(JSON.stringify(Intl.NumberFormat('en-US').resolvedOptions()))
"""},
    "currency": {"run.cjs": """
for(const currency of ['USD','JPY','EUR','KWD']){
 const f=new Intl.NumberFormat('en-US',{style:'currency',currency})
 console.log(currency,f.format(1234.5678),JSON.stringify(f.formatToParts(-1234.56)))
}
console.log(new Intl.NumberFormat('ja-JP',{currency:'JPY',style:'currency'}).format(2323))
console.log(new Intl.NumberFormat('en',{style:'unit',unit:'kilometer-per-hour',unitDisplay:'long'}).format(85))
console.log(new Intl.NumberFormat('en',{notation:'compact'}).format(11000))
"""},
    "calendar": {"run.cjs": """
const dec=new Date('2020-12-31T16:30:01.001Z')
console.log(dec.toLocaleString(),new Date(0).toLocaleString(),new Date(NaN).toLocaleDateString('en'))
for (const tag of ['en-US','ja-JP','de-DE']) {
 const f=new Intl.DateTimeFormat(tag,{timeZone:'Asia/Tokyo',year:'numeric',month:'long',day:'numeric'})
 console.log(f.format(dec),JSON.stringify(f.formatToParts(dec)))
 console.log(dec.toLocaleDateString(tag,{timeZone:'UTC'}),dec.toLocaleTimeString(tag,{timeZone:'UTC'}))
 console.log(Intl.DateTimeFormat(tag,{dateStyle:'short',timeZone:'UTC'}).format(dec))
}
const opts={timeZone:'America/New_York',hourCycle:'h23',hour:'2-digit',minute:'2-digit'}
console.log(Intl.DateTimeFormat('en-US',opts).format(new Date(0)))
console.log(JSON.stringify(Intl.DateTimeFormat('en-US',{timeZone:'UTC'}).resolvedOptions()))
"""},
    "collator": {"run.cjs": """
const f=new Intl.Collator('en',{numeric:true,sensitivity:'base'})
console.log(['a12','A1','a2','b'].sort(f.compare).join(),f.compare('a','á'))
console.log('ä'.localeCompare('z','sv'),'ö'.localeCompare('z','de'))
console.log(JSON.stringify(new Intl.Collator('de').resolvedOptions()))
for(const tag of ['en','ja','ar','fr']) {
 const p=new Intl.PluralRules(tag)
 console.log(tag,[0,1,2,3,4,11,22,45].map(n=>p.select(n)).join(),p.resolvedOptions().pluralCategories.join())
}
"""},
    "segments": {"run.cjs": """
for (const [tag,mode,text] of [['ja','grapheme','a👨‍👩‍👧‍👦が!'],['en','word','One 42.5!'],['en','sentence','Go now. Right?']]) {
 const segments = new Intl.Segmenter(tag,{granularity:mode}).segment(text)
 console.log(JSON.stringify([...segments].map(s=>[s.index,s.segment,s.isWordLike])))
 console.log(segments.containing(2)?.segment,segments.containing(-1))
}
"""},
    "relative": {"run.cjs": """
for (const tag of ['en','ja','de']) {
 const f=new Intl.RelativeTimeFormat(tag,{numeric:'auto'})
 console.log(f.format(-1,'days'), f.format(5,'hour'),JSON.stringify(f.formatToParts(-42,'days')))
 const list=new Intl.ListFormat(tag,{type:'disjunction'})
 console.log(list.format(['a','b','c']),JSON.stringify(list.formatToParts(['a','b'])))
}
"""},
    "errors": {"run.cjs": """
for (const f of [()=>Intl.NumberFormat('en',{style:'currency'}),()=>Intl.NumberFormat('en',{maximumFractionDigits:-1}),
 ()=>Intl.DateTimeFormat('en',{timeZone:'No/Such'}),()=>Intl.DateTimeFormat('en').format(NaN),
 ()=>new Intl.ListFormat('en').format(['a',3]),()=>new Intl.Segmenter('en',{granularity:'page'}),
 ()=>new Intl.RelativeTimeFormat('en').format(1,'yearly')]) {
  try { console.log(f()) } catch(e) { console.log(e.name) }
}
"""},
}


CASES["inline"] = {
    "combined": {"__entry__":"-pe", "__args__":["process.execArgv.join('|')"]},
    "print-eval": {"__entry__":"-p", "__args__":["-e","8+5"]},
    "eval-option": {"__entry__":"--eval=console.log(process.argv.slice(1).join('|'))",
                    "__args__":["--","-x","y"]},
    "after-source": {"__entry__":"-e", "__args__":["console.log(process.execArgv.length)", "--no-warnings"]},
    "escape-negative": {"__entry__":"-p", "__args__":[r"\-1"]},
    "stdin-print": {"__entry__":"--print", "__stdin__":"6 * 7"},
    "repeat-eval": {"__entry__":"-p", "__args__":["1+2","-e","2+3"]},
}
CASES["temporal"] = runpy.run_path(str(ROOT / "tests/temporal/cases.py"))["CASES"]
CASES["sqlite"] = runpy.run_path(str(ROOT / "tests/sqlite/cases.py"))["CASES"]
for name in ("lifetime", "promises", "warnings", "resume", "workers"):
    CASES["async"]["timers-" + name] = {
        "main.cjs": (ROOT / "tests/timers" / (name + ".cjs")).read_text(encoding="utf-8"),
    }
# The fixture asserts the complete warning sequence without the process ID.
CASES["async"]["timers-warnings"]["__flags__"] = ["--no-warnings"]
CASES["async"]["weak-checkpoint"] = {
    "main.cjs": (ROOT / "tests/process/weak-checkpoint.cjs").read_text(encoding="utf-8"),
    "__flags__": ["--expose-internals", "--expose-gc"],
}
CASES["async"]["domain-stack"] = {
    "main.cjs": (ROOT / "tests/process/domain-stack.cjs").read_text(encoding="utf-8"),
}
for flag in ("--async-context-frame", "--no-async-context-frame"):
    CASES["async"]["timers-" + flag[2:]] = {
        "main.cjs": (ROOT / "tests/timers/context.cjs").read_text(encoding="utf-8"),
        "__flags__": ["--expose-internals", flag],
    }
CASES["options"] = runpy.run_path(str(ROOT / "tests/loader/options.py"))["CASES"]
for name in ("arguments", "exit", "warnings", "environment", "redirect", "timezone", "recovery",
             "env-file", "env-file-cli", "env-file-worker"):
    CASES["options"]["process-" + name] = {
        "main.cjs": (ROOT / "tests/process" / (name + ".cjs")).read_text(encoding="utf-8"),
        "__timeout__": 25 if name in {"exit", "redirect", "recovery"} else 8,
    }
CASES["options"]["process-warnings"]["__flags__"] = ["--no-warnings"]
CASES["options"]["process-environment"]["__node_options__"] = "--pending-deprecation --no-warnings"
for mode in ("arguments", "invalid", "providers", "custom", "workers"):
    CASES["options"]["vfs-load-" + mode] = {
        "main.cjs": (ROOT / "tests/loader/vfs-load.cjs").read_text(encoding="utf-8"),
        "__args__": [mode],
        "__timeout__": 30,
    }
CASES["options"]["trace-sync-io"] = {
    "main.cjs": (ROOT / "tests/loader/trace-sync-io.cjs").read_text(encoding="utf-8"),
    "__timeout__": 15,
}
CASES["rejections"] = runpy.run_path(str(ROOT / "tests/loader/rejections.py"))["CASES"]
CASES["resolution"] = runpy.run_path(str(ROOT / "tests/loader/cases.py"))["CASES"]
for fixture in ("live.mjs", "find.cjs", "edge.cjs", "shapes.cjs", "legacy.cjs", "errors.cjs",
                "paths.cjs", "cache.cjs", "extensions.cjs", "register.cjs"):
    name, extension = fixture.split(".")
    CASES["resolution"]["module-" + name] = {
        "main." + extension: (ROOT / "tests/loader" / ("module-" + fixture)).read_text(encoding="utf-8"),
        "__flags__": ["--no-warnings"] if name in ("legacy", "extensions", "register") else [],
    }
for case in ("diagnostics", "iterators", "namespace", "shadow", "tla",
             "commonjs-bindings", "commonjs-error", "esm-scope",
             "commonjs-cache", "esm-cycles"):
    CASES["resolution"]["module-" + case] = {
        "main.cjs": (ROOT / "tests/loader" / ("module-" + case + ".cjs")).read_text(encoding="utf-8"),
        "__flags__": ["--no-experimental-require-module", "--no-warnings"] if case == "diagnostics" else [],
    }
for case in ("tla-locations", "trace", "trace-options", "inline", "inline-scope",
             "package-map", "package-map-errors", "package-map-options", "json-errors", "hook-results",
             "entry-url", "entry-error"):
    CASES["resolution"]["module-" + case] = {
        "main.cjs": (ROOT / "tests/loader" / ("module-" + case + ".cjs")).read_text(encoding="utf-8"),
        "__flags__": ["--experimental-print-required-tla"] if case == "tla-locations" else [],
        "__timeout__": 30,
    }
for case in ("types", "bytes", "order", "options"):
    for enabled in ((False, True) if case in ("types", "bytes") else (case == "order",)):
        suffix = "-text" if enabled else ""
        CASES["resolution"]["module-import-" + case + suffix] = {
            "main.cjs": (ROOT / "tests/loader" / ("module-import-" + case + ".cjs")).read_text(encoding="utf-8"),
            "__flags__": ["--no-warnings", *(["--experimental-import-text"] if enabled else [])],
            "__timeout__": 30,
        }
for case, fixture, flags in (
    ("meta", "meta-resolve", ["--expose-internals"]),
    ("meta-resolve", "meta-resolve", ["--expose-internals", "--experimental-import-meta-resolve"]),
    ("nested-hooks", "nested-hooks", ["--no-warnings"]),
):
    CASES["resolution"]["module-" + case] = {
        "main.mjs": (ROOT / "tests/loader" / ("module-" + fixture + ".mjs")).read_text(encoding="utf-8"),
        "__flags__": flags,
    }
for mode in ("sync", "async"):
    CASES["resolution"]["module-source-" + mode] = {
        "main.mjs": (ROOT / "tests/loader/module-source-context.mjs").read_text(encoding="utf-8"),
        "__flags__": ["--no-warnings"],
        "__args__": [mode],
    }
for mode in ("direct", "chain"):
    CASES["resolution"]["module-forward-" + mode] = {
        "main.mjs": (ROOT / "tests/loader/module-forward-arguments.mjs").read_text(encoding="utf-8"),
        "__flags__": ["--no-warnings"],
        "__args__": [mode],
    }
CASES["resolution"]["module-format-hints"] = {
    "main.mjs": (ROOT / "tests/loader/module-format-hints.mjs").read_text(encoding="utf-8"),
    "__flags__": ["--no-warnings"],
    "__timeout__": 30,
}
CASES["resolution"]["module-url-formats"] = {
    "main.cjs": (ROOT / "tests/loader/module-url-formats.cjs").read_text(encoding="utf-8"),
    "__flags__": ["--expose-internals"],
}
CASES["resolution"]["module-internal-exports"] = {
    "main.cjs": (ROOT / "tests/loader/module-internal-exports.cjs").read_text(encoding="utf-8"),
    "__flags__": ["--expose-internals"],
}
for mode in ("plain", "source-maps"):
    CASES["resolution"]["module-export-diagnostics-" + mode] = {
        "main.cjs": (ROOT / "tests/loader/module-export-diagnostics.cjs").read_text(encoding="utf-8"),
        "__flags__": ["--no-warnings", *(["--enable-source-maps"] if mode == "source-maps" else [])],
        "__timeout__": 30,
    }
for mode in ("cjs", "mjs", "workers", "hooks"):
    CASES["resolution"]["module-links-" + mode] = {
        "main.cjs": (ROOT / "tests/loader/module-links.cjs").read_text(encoding="utf-8"),
        "__args__": [mode],
        "__timeout__": 30,
    }
CASES["resolution"]["module-run-main"] = {
    "main.cjs": "console.log('executed', require.main === module, module.id)",
    "setup.cjs": (ROOT / "tests/loader/module-setup.cjs").read_text(encoding="utf-8"),
    "__flags__": ["--require", "./setup.cjs"],
}
CASES["typescript"] = runpy.run_path(str(ROOT / "tests/loader/typescript.py"))["CASES"]
CASES["hooks"] = runpy.run_path(str(ROOT / "tests/loader/hooks.py"))["CASES"]
for name in ("thread", "order", "validation", "commonjs", "warnings", "flags", "outcome",
             "binary", "assertions", "ownership"):
    flags = ["--no-warnings", "--conditions=custom"] if name in ("thread", "validation") else []
    if name in ("order", "binary", "ownership"):
        flags = ["--no-warnings"]
    CASES["hooks"]["async-" + name] = {
        "main.cjs": (ROOT / "tests/loader" / ("async-" + name + ".cjs")).read_text(encoding="utf-8"),
        "__flags__": flags,
        "__timeout__": 30,
    }

CASES["signals"] = runpy.run_path(str(ROOT / "tests/loader/signals.py"))["CASES"]
CASES["cluster"] = runpy.run_path(str(ROOT / "tests/loader/cluster.py"))["CASES"]
CASES["resources"] = runpy.run_path(str(ROOT / "tests/loader/resources.py"))["CASES"]
CASES["ipc"].update(runpy.run_path(str(ROOT / "tests/loader/cluster.py"))["IPC"])
for name in (
    "kdf-inputs", "kdf-errors", "kdf-lifecycle", "kdf-workers", "scrypt",
    "digest-aliases", "digest-stream", "random-views", "random-callbacks", "random-validation",
    "web-digest", "web-derivation", "web-aes", "web-keygen", "web-getters", "web-public",
    "cipher-state", "cipher-stream", "cipher-options",
):
    CASES["crypto"][name] = {
        "main.cjs": (ROOT / "tests/crypto" / (name + ".cjs")).read_text(encoding="utf-8"),
        "__timeout__": 15,
    }
# Observe the warning objects in the fixture without the PID-dependent
# process prefix used by the default stderr warning renderer.
for name in ("digest-stream", "web-digest", "web-aes", "cipher-options"):
    CASES["crypto"][name]["__flags__"] = ["--no-warnings"]
for name in ("stdio-positions", "stdio-pipes", "stdio-incomplete"):
    CASES["ipc"][name] = {
        "main.cjs": (ROOT / "tests/child" / (name + ".cjs")).read_text(encoding="utf-8"),
        "__timeout__": 15,
    }
for name in ("options", "encoding", "large-output", "raw", "stack", "stdio-sync", "stdio-output", "file-size-limit"):
    CASES["child"][name] = {
        "main.cjs": (ROOT / "tests/child" / (name + ".cjs")).read_text(encoding="utf-8"),
        "__timeout__": 35 if name == "encoding" else 15,
    }



def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_sources(cwd, files):
    cwd.mkdir(parents=True, exist_ok=True)
    for filename, content in files.items():
        if filename.startswith("__"):
            continue
        dest = cwd / filename
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(content, encoding="utf-8")


def execute(binary, cwd, files):
    entry = files.get("__entry__", next(iter(files)))
    argv = [str(binary), *files.get("__flags__", []), entry, *files.get("__args__", [])]
    env = {"TEST_VALUE": "dummy", "PATH": "/nonexistent", "LANG": "C.UTF-8",
           "TZ": "UTC", "TMPDIR": str(cwd), "NODE_DISABLE_COMPILE_CACHE": "1"}
    if "__node_options__" in files:
        env["NODE_OPTIONS"] = files["__node_options__"]
    try:
        result = subprocess.run(argv, cwd=cwd, env=env, text=True, input=files.get("__stdin__", ""),
                                capture_output=True, timeout=files.get("__timeout__", 8))
        status = "CRASH" if result.returncode < 0 else "EXIT"
        code, out, err = result.returncode, result.stdout, result.stderr
    except subprocess.TimeoutExpired as ex:
        status, code = "TIMEOUT", None
        out, err = (ex.stdout or b"").decode(), (ex.stderr or b"").decode()
    effects = {str(f.relative_to(cwd)): digest(f) for f in cwd.rglob("*")
               if f.is_file() and str(f.relative_to(cwd)) not in files}
    return {"argv": argv, "cwd": str(cwd), "env": env, "state": status, "exit": code,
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
