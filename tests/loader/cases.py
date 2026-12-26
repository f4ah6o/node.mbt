"""Filesystem and URL boundaries, checked against the unchanged Node CLI."""
import json

CASES = {
    "cache-attributes": {
        "main.mjs": """import data from './value.json' with { type: 'json' }
import * as js from './other.mjs'
for (const [id,attrs] of [
  ['./value.json', undefined], ['./value.json',{type:'css'}],
  ['./value.json',{type:'json', language:'en'}], ['./value.json',{type:'json'}],
  ['./other.mjs',{type:'json'}], ['./other.mjs',{type:'javascript'}],
  ['./other.mjs',{extra:'true'}], ['node:fs',{type:'json'}]
]) {
  try {
    const ns=await import(id, {with:attrs})
    console.log('loaded',ns.default===data,ns===js)
  } catch(e) {console.log(e.name,e.code)}
}
""", "value.json": '{"value":1}', "other.mjs": "export default 2"
    },
    "json-identities": {
        "main.mjs": """import {createRequire} from 'node:module'
import a from './numbers.json' with {type:'json'}
import b from './numbers.json?alt' with {type:'json'}
import c from './numbers.json#frag' with {type:'json'}
const r=createRequire(import.meta.url)
const d=(await import('./numbers.json?alt',{with:{type:'json'}})).default
console.log(a===b,b===c,a===r('./numbers.json'),d===b)
a.push(5)
console.log(a.join('-'),b.join('-'),c.join('-'))
""", "numbers.json": "[1,2]"
    },
    "escaped-names": {
        "main.mjs": """for (const id of ['./name%23part.mjs', './name%3Fpart.mjs?value', './a%2525.mjs#x',
    './a%2525.mjs#x', './a%2525.mjs#y', './a b.mjs', './a%20b.mjs', './sub%2Fbad.mjs']) {
  try {const {default:[n,file,url]}=await import(id)
    console.log(n,file.split('/').pop(),url.split('/').pop())
  } catch(e) {console.log(e.name,e.code)}
}
""",
        **{p: "globalThis.count=(globalThis.count||0)+1;export default [count,import.meta.filename,import.meta.url]"
           for p in ["name#part.mjs", "name?part.mjs", "a%25.mjs", "a b.mjs"]}
    },
    "resolve-urls": {
        "main.mjs": """for(const id of ['node:fs','fs','node:absent','./file.mjs?option#value','./not created.mjs',
  './dir/', './dir/index.mjs', 'other/missing.js', 'not-created','./bad%2Fname','https://example.invalid/x',
  'data:text/javascript,42', 'file://' + import.meta.dirname + '/unknown%20file']) {
  try {console.log(import.meta.resolve(id).replace(import.meta.dirname,'/case'))}
  catch(e) {console.log(e.name,e.code)}
}
""",
        "file.mjs": "", "dir/index.mjs": "", "node_modules/other/package.json": '{"name":"other"}'
    },
    "data": {
        "main.mjs": """for (const [id,opts] of [
  ['data:text/javascript,export%20default%20%22str%22'],
  ['data:text/javascript,export default 42#fragment'],
  ['data:text/javascript;charset=utf-8,export default 23'],
  ['data:text/javascript;base64,ZXhwb3J0IGRlZmF1bHQgNw=='],
  ['data:application/json,%7B%22a%22:1%7D',{with:{type:'json'}}],
  ['data:application/json,%5B4%5D'],
  ['data:text/plain,ok'],
  ['data:text/javascript,import%20%22./child.mjs%22'],
  ['data:text/javascript,export default import.meta.main'],
  ['data:text/javascript,export default import.meta.resolve("node:fs")']
]) {
  try {console.log(JSON.stringify((await import(id,opts)).default))}
  catch(e) {console.log(e.constructor.name,e.code??'none')}
}
""", "child.mjs": "export default 1"
    },
    "formats": {
        "main.mjs": """for(const file of ['./read.txt','./run.xyz','./lib.js','./extensionless','./cjs.js','./bad.mjs']) {
  try {console.log(file,(await import(file)).default)}
  catch(e){console.log(file,e.name,e.code||'syntax')}
}
""",
        "read.txt": "module.exports='text'", "run.xyz":"export default 'xyz'",
        "lib.js": "export default 42", "extensionless": "export default 'no-ext'",
        "cjs.js": "module.exports=17", "bad.mjs": "export default ="
    },
    "bare-override": {
        "main.cjs": """const fs = require('fs')
const m = require('node:module')
require.cache.fs={exports:'shadow'}
console.log(require('fs')==='shadow',require('node:fs')===fs,process.getBuiltinModule('fs')===fs)
console.log(m.isBuiltin('node:test'),m.isBuiltin('test'),m.isBuiltin('node:node:fs'))
delete require.cache.fs
console.log(require('fs')===fs)
const r = m.createRequire(__dirname+'/inner/')
console.log(r('./x'),r.resolve('./x')===require.resolve('./inner/x'))
""", "inner/x.js": "module.exports=5"
    },
    "mapped": {
        "package.json": json.dumps({"name":"host","imports":{"#other":"other", "#local/*":"./lib/*.mjs",
                            "#format":{"require":"./req.cjs","import":"./imp.mjs"}},
                            "exports":{".":"./lib/main.mjs"}}),
        "lib/main.mjs": "export default 5", "lib/a.mjs": "export default 6", "imp.mjs":"export default 7",
        "req.cjs":"module.exports=8", "node_modules/other/index.js":"module.exports=9",
        "node_modules/other/package.json":'{"main":"index.js"}'
    },
    "package-targets": {
        "main.mjs": """for(const id of ['a','b','c','d','e','f','g/h','nested/prefix/value.js','mixed']) {
  try {console.log(id,(await import(id)).default)}catch(e){console.log(id,e.code)}
}
""",
        **{f"node_modules/{name}/package.json": json.dumps({"exports":value}) for name,value in {
            "a":["../outside.js","./ok.js"], "b":["bogus", None, "./ok.js"],
            "c":"./%2e%2e/outside.js", "d": {"0":"./ok.js","default":"./ok.js"},
            "e": "./NODE_MODULES/ignored.js", "f":{"default":14}, "g":{"./*":"./files/*.js"},
            "nested":{"./prefix/*":"./normal/*","./prefix/*.js":"./specific/*.js"},
            "mixed":{".":"./ok.js","require":"./bad.js"}}.items()},
        **{f"node_modules/{name}/ok.js":"module.exports='ok'" for name in ["a","b","d","mixed"]},
        "node_modules/g/files/h.js":"module.exports='h'",
        "node_modules/nested/specific/value.js":"module.exports='specific'",
        "node_modules/nested/normal/value.js":"module.exports='normal'"
    },
    "process-tag": {
        "main.cjs": """console.log(Object.prototype.toString.call(process),process.constructor.name)
const d=Object.getOwnPropertyDescriptor(process,Symbol.toStringTag)
console.log(d?.value,d?.writable,d?.configurable,d?.enumerable,process instanceof require('events'))
"""
    }
}
CASES["mapped"] = {"main.mjs": """import host from 'host'
import a from '#local/a'
import other from '#other'
import f from '#format'
import {createRequire} from 'node:module'
console.log(host,a,other,f,createRequire(import.meta.url)('#format'))
""", **CASES["mapped"]}

# Keep stderr byte-for-byte, including the source position from the compiler.
CASES.update({
    "pending-main": {
        "main.mjs": """process.on('beforeExit', code => console.log('before',code,process.exitCode))
process.on('exit', code => console.log('exit',code,process.exitCode))
const words = 'await'; await Promise.resolve(42); const x = await new Promise(()=>{})
""", "__code__": 13
    },
    "pending-dependencies": {
        "main.mjs": "import './left.mjs';import './right.mjs'; await new Promise(()=>{})",
        "left.mjs": "const t = 7;\n\tconst left=await new Promise(()=>{})",
        "right.mjs": "await new Promise(()=>{})",
        "__code__": 13
    },
    "pending-dynamic": {
        "main.mjs": "console.log('dynamic')\n  await import('./nested.mjs')",
        "nested.mjs": "await new Promise(()=>{})",
        "__code__": 13
    },
    "pending-quiet": {
        "main.mjs": "await new Promise(()=>{})",
        "__flags__": ["--no-warnings"], "__code__": 13
    },
    "pending-exit-code": {
        "main.mjs": "process.exitCode=27; await new Promise(()=>{})", "__code__": 27
    },
    "pending-before-exit": {
        "main.mjs": """let go
const job=new Promise(r=>go=r)
process.once('beforeExit',()=>go('continued'))
console.log(await job)
"""
    },
    "pending-source-changed": {
        "main.mjs": """import fs from 'node:fs'
fs.writeFileSync(import.meta.filename,'')
if (false) await Promise.resolve()
const hold = await new Promise(()=>{})
""", "__code__": 13
    },
})

CASES.update({
    "package-ancestor-special-path": {
        "__entry__": "project#1/main.mjs",
        "project#1/package.json": '{"name":"host","type":"module"}',
        "project#1/main.mjs": "import sub from 'ext/sub.js'\nconsole.log(sub)\n",
        "project#1/node_modules/ext/package.json": '{"name":"ext"}',
        "project#1/node_modules/ext/sub.js": "export default 'ok-js'",
    },
    "package-ancestor-question-path": {
        "__entry__": "project?2/main.mjs",
        "project?2/package.json": '{"name":"host","type":"module"}',
        "project?2/main.mjs": "import sub from 'ext/sub.js'\nconsole.log(sub)\n",
        "project?2/node_modules/ext/package.json": '{"name":"ext"}',
        "project?2/node_modules/ext/sub.js": "export default 'ok-js'",
    },
})

CASES.update({
    "package-resolution-edges": {
        "main.mjs": r"""
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
for (const id of ['./file.js/','./file.js/.','./dir/','./dir/.']) {
  try { console.log('require',id,require(id)) } catch(e) { console.log('require',id,e.code) }
}
console.log('meta',import.meta.resolve('./file.js/').endsWith('/file.js/'),
  import.meta.resolve('./dir/').endsWith('/dir/'))
console.log('legacy',require('legacy'),(await import('legacy')).default)
try { console.log('missing-main',(await import('missing-main')).default) }
catch(e) { console.log('missing-main',e.code) }
console.log('fallback-index',(await import('fallback-index')).default)
for (const id of ['./sub/entry.cjs','./sub/probe.mjs']) await import(id)
""",
        "file.js": "module.exports='file'",
        "dir/index.js": "module.exports='dir'",
        "node_modules/legacy/package.json": '{"exports":5,"main":"./index.js"}',
        "node_modules/legacy/index.js": "module.exports='legacy'",
        "node_modules/missing-main/package.json": '{"main":"missing.js"}',
        "node_modules/fallback-index/package.json": '{"main":"missing.js"}',
        "node_modules/fallback-index/index.js": "module.exports='fallback'",
        "node_modules/shadow/package.json": '{"main":"index.js"}',
        "node_modules/shadow/index.js": "module.exports='outer'",
        "node_modules/shadow/x.js": "module.exports='outer-x'",
        "sub/entry.cjs": "try { console.log('shadow-require',require('shadow')) } catch(e) { console.log('shadow-require',e.code) }",
        "sub/probe.mjs": "try { console.log('shadow-import',(await import('shadow/x')).default) } catch(e) { console.log('shadow-import',e.code) }",
        "sub/node_modules/shadow/package.json": '{"main":"missing.js"}'
    },
    "package-imports-specifiers": {
        "main.mjs": r"""
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
for (const id of ['#','#local/']) {
  try { await import(id); console.log('import',id,'loaded') } catch(e) { console.log('import',id,e.code) }
  try { require(id); console.log('require',id,'loaded') } catch(e) { console.log('require',id,e.code) }
}
console.log('local',require('#local'),(await import('#local')).default)
await import('./plain/check.mjs')
""",
        "package.json": json.dumps({"name":"host","imports":{"#local":"./local.cjs"}}),
        "local.cjs": "module.exports='local'",
        "plain/package.json": '{"name":"plain"}',
        "plain/check.mjs": r"""
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
for (const id of ['#missing','#found','#','#found/']) {
  try { console.log('plain-require',id,require(id)) } catch(e) { console.log('plain-require',id,e.code) }
}
for (const id of ['#missing','#']) {
  try { console.log('plain-import',id,(await import(id)).default) } catch(e) { console.log('plain-import',id,e.code) }
}
""",
        "plain/node_modules/#found/index.js": "module.exports='hash'"
    },
    "package-imports-primitive": {
        "main.mjs": r"""
for (const id of ['./number/check.mjs','./bool/check.mjs','./null/check.mjs']) await import(id)
""",
        "number/package.json": '{"name":"number","imports":5}',
        "number/check.mjs": r"""
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
for (const id of ['#found','#','#missing']) {
  try { console.log('number-require',id,require(id)) } catch(e) { console.log('number-require',id,e.code) }
}
for (const id of ['#missing','#found']) {
  try { console.log('number-import',id,(await import(id)).default) } catch(e) { console.log('number-import',id,e.code) }
}
""",
        "bool/package.json": '{"name":"bool","imports":true}',
        "bool/check.mjs": r"""
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
for (const id of ['#found','#']) {
  try { console.log('bool-require',id,require(id)) } catch(e) { console.log('bool-require',id,e.code) }
}
""",
        "null/package.json": '{"name":"null","imports":null}',
        "null/check.mjs": r"""
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
for (const id of ['#found','#']) {
  try { console.log('null-require',id,require(id)) } catch(e) { console.log('null-require',id,e.code) }
}
""",
        "node_modules/#found/index.js": "module.exports='hash'"
    },
})

CASES.update({
    "package-target-suffixes": {
        "__entry__": "main.mjs",
        "package.json": json.dumps({
            "name": "host", "type": "module", "exports": {
                "./plain": "./index.mjs",
                "./q": "./index.mjs?x",
                "./qsame": "./index.mjs?x",
                "./q2": "./index.mjs?y",
                "./frag": "./index.mjs#frag",
                "./fragsame": "./index.mjs#frag",
                "./frag2": "./index.mjs#other",
                "./both": "./index.mjs?x#y",
                "./space": "./index.mjs?a b",
                "./spaceenc": "./index.mjs?a%20b",
                "./pat/*": "./lib/*.mjs?v=1",
                "./pct": "./name%23part.mjs?x",
                "./pct2": "./name%3Fpart.mjs#y",
                "./pct3": "./a%2525.mjs?z",
                "./pct4": "./a%20b.mjs",
                "./qempty": "./index.mjs?",
                "./fempty": "./index.mjs#",
                "./qemptyf": "./index.mjs?#frag",
                "./qxhempty": "./index.mjs?x#",
                "./hashq": "./index.mjs#?",
                "./hashfrag": "./index.mjs#frag?",
                "./hashfrag2": "./index.mjs#frag#",
                "./qx": "./index.mjs?x?",
                "./qxhash": "./index.mjs?x##",
                "./bad": "./bad%2Fname.mjs?x",
                "./missing": "./absent.mjs?x",
            },
        }),
        "main.mjs": r"""
const a = await import('host/q')
const b = await import('host/qsame')
const c = await import('host/q2')
const f1 = await import('host/frag')
const f2 = await import('host/fragsame')
const f3 = await import('host/frag2')
console.log('identity', a === b, a === c, f1 === f2, f1 === f3)
const plain = await import('host/plain')
console.log('empty-identity',
  (await import('host/qempty')) === plain,
  (await import('host/fempty')) === plain,
  (await import('host/qemptyf')) === f1,
  (await import('host/qxhempty')) === a)
for (const id of ['host/plain', 'host/q', 'host/q2', 'host/frag', 'host/frag2',
  'host/both', 'host/space', 'host/spaceenc', 'host/pat/x', 'host/pct', 'host/pct2',
  'host/pct3', 'host/pct4', 'host/qempty', 'host/fempty', 'host/qemptyf', 'host/qxhempty',
  'host/hashq', 'host/hashfrag', 'host/hashfrag2', 'host/qx', 'host/qxhash']) {
  const m = await import(id)
  console.log(id, JSON.stringify(m.default))
}
for (const id of ['host/bad', 'host/missing']) {
  try { await import(id); console.log(id, 'loaded') } catch (e) { console.log(id, e.code) }
}
console.log('resolve', ['host/q', 'host/frag', 'host/pat/x', 'host/pct', 'host/pct2',
  'host/qempty', 'host/fempty', 'host/qemptyf', 'host/qxhempty']
  .concat(['host/hashq', 'host/hashfrag', 'host/hashfrag2', 'host/qx', 'host/qxhash'])
  .map(id => import.meta.resolve(id).split('/').pop()).join(' '))
""",
        **{p: "globalThis.loads=(globalThis.loads||0)+1;export default [loads,import.meta.url.split('/').pop(),import.meta.filename.split('/').pop()]"
           for p in ["index.mjs", "lib/x.mjs", "name#part.mjs", "name?part.mjs", "a%25.mjs", "a b.mjs"]},
    },
    "package-imports-target-suffixes": {
        "__entry__": "main.mjs",
        "package.json": json.dumps({
            "name": "host", "type": "module", "imports": {
                "#q": "./index.mjs?x",
                "#qsame": "./index.mjs?x",
                "#q2": "./index.mjs?y",
                "#frag": "./index.mjs#frag",
                "#fragsame": "./index.mjs#frag",
                "#frag2": "./index.mjs#other",
                "#both": "./index.mjs?x#y",
                "#space": "./index.mjs?a b",
                "#spaceenc": "./index.mjs?a%20b",
                "#star/*": "./lib/*.mjs?v=1",
                "#plain/*": "./lib/*.mjs",
                "#pct": "./name%23part.mjs?x",
                "#pct2": "./name%3Fpart.mjs#y",
                "#pct3": "./a%2525.mjs?z",
                "#pct4": "./a%20b.mjs",
                "#bad": "./bad%2Fname.mjs?x",
                "#missing": "./absent.mjs?x",
                "#with?q": "./index.mjs?keyq",
                "#with#f": "./index.mjs#keyf",
            },
        }),
        "main.mjs": r"""
const a = await import('#q')
const b = await import('#qsame')
const c = await import('#q2')
const f1 = await import('#frag')
const f2 = await import('#fragsame')
const f3 = await import('#frag2')
console.log('identity', a === b, a === c, f1 === f2, f1 === f3)
for (const id of ['#q', '#q2', '#frag', '#frag2', '#both', '#space', '#spaceenc',
  '#star/x', '#plain/y', '#pct', '#pct2', '#pct3', '#pct4', '#with?q', '#with#f']) {
  const m = await import(id)
  console.log(id, JSON.stringify(m.default))
}
for (const id of ['#q?ignored', '#q#ignored', '#bad', '#missing']) {
  try { await import(id); console.log(id, 'loaded') } catch (e) { console.log(id, e.code) }
}
""",
        **{p: "globalThis.loads=(globalThis.loads||0)+1;export default [loads,import.meta.url.split('/').pop(),import.meta.filename.split('/').pop()]"
           for p in ["index.mjs", "lib/x.mjs", "lib/y.mjs", "name#part.mjs", "name?part.mjs", "a%25.mjs", "a b.mjs"]},
    },
    "package-target-query-cjs": {
        "__entry__": "main.mjs",
        "package.json": json.dumps({
            "name": "host", "exports": {
                "./cjs": "./mod.cjs?x",
                "./cjsfrag": "./mod.cjs#frag",
                "./esm": "./mod.mjs?z",
                "./esmfrag": "./mod.mjs#g",
            }, "imports": {
                "#cjs": "./local.cjs?x",
                "#cjsfrag": "./local.cjs#frag",
                "#esm": "./mod.mjs?y",
                "#esmfrag": "./mod.mjs#h",
            },
        }),
        "main.mjs": r"""
import {createRequire} from 'node:module'
const require = createRequire(import.meta.url)
for (const id of ['host/cjs', 'host/cjsfrag', 'host/esm', 'host/esmfrag',
  '#cjs', '#cjsfrag', '#esm', '#esmfrag']) {
  try { console.log('require', id, JSON.stringify(require(id))) }
  catch (e) { console.log('require', id, e.code) }
}
for (const id of ['host/cjs', 'host/esm', '#cjs', '#esm']) {
  console.log('resolve', id, require.resolve(id).split('/').pop())
}
for (const id of ['host/cjs', 'host/esm', '#cjs', '#esm']) {
  try { console.log('import', id, JSON.stringify((await import(id)).default)) }
  catch (e) { console.log('import', id, e.code) }
}
""",
        "mod.cjs": "globalThis.cjsLoads=(globalThis.cjsLoads||0)+1;module.exports=[cjsLoads,__filename.split('/').pop(),module.id.split('/').pop()]",
        "local.cjs": "globalThis.localLoads=(globalThis.localLoads||0)+1;module.exports=[localLoads,__filename.split('/').pop(),module.id.split('/').pop()]",
        "mod.mjs": "globalThis.esmLoads=(globalThis.esmLoads||0)+1;export default [esmLoads,import.meta.url.split('/').pop()]",
    },
})

CASES.update({
    "package-imports-cjs-targets": {
        "__entry__": "main.mjs",
        "package.json": json.dumps({
            "name": "host", "imports": {
                "#ext": "ext",
                "#extSub": "ext/sub",
                "#extSubExt": "ext/sub.js",
                "#scoped": "@scope/pkg/deep/item",
                "#alias": "#real",
                "#real": "./real.cjs",
                "#loopA": "#loopB",
                "#loopB": "#loopA",
                "#local": "./local.cjs?q",
                "#ex2": "ex2/sub",
                "#cond": "cond",
                "#condOnlyImport": "condOnlyImport",
                "#extq": "ext2/sub?q",
                "#extf": "ext2/sub.js#f",
                "#extRoot": "ext?q",
                "#patSub": "pat/sub?q",
                "#exactSuffix": "exact/sub?q",
                "#patFixed": "patsuffix/sub?q",
            },
        }),
        "main.mjs": r"""
import {createRequire} from 'node:module'
const require = createRequire(import.meta.url)
for (const id of ['#ext', '#extSub', '#extSubExt', '#scoped', '#alias', '#loopA', '#local', '#ex2',
  '#cond', '#condOnlyImport', '#extq', '#extf', '#extRoot', '#patSub', '#exactSuffix', '#patFixed']) {
  try { console.log('require', id, JSON.stringify(require(id))) }
  catch (e) { console.log('require', id, e.code) }
}
for (const id of ['#extSub', '#extSubExt', '#alias', '#loopA', '#ex2',
  '#cond', '#condOnlyImport', '#extq', '#extf', '#extRoot', '#patSub', '#exactSuffix', '#patFixed']) {
  try { console.log('import', id, JSON.stringify((await import(id)).default)) }
  catch (e) { console.log('import', id, e.code) }
}
console.log('evaluations', globalThis.aliasLoads || 0, globalThis.localLoads || 0)
""",
        "real.cjs": "globalThis.aliasLoads=(globalThis.aliasLoads||0)+1;module.exports=['alias',aliasLoads]",
        "local.cjs": "globalThis.localLoads=(globalThis.localLoads||0)+1;module.exports=['local',localLoads]",
        "node_modules/ext/package.json": '{"name":"ext","main":"index.js"}',
        "node_modules/ext/index.js": "module.exports='ext-index'",
        "node_modules/ext/sub.js": "module.exports='ext-sub'",
        "node_modules/@scope/pkg/package.json": '{"name":"@scope/pkg"}',
        "node_modules/@scope/pkg/deep/item.js": "module.exports='scoped-item'",
        "node_modules/ex2/package.json": json.dumps({"name": "ex2", "exports": {"./sub": "./lib/sub.js?q"}}),
        "node_modules/ex2/lib/sub.js": "globalThis.ex2Loads=(globalThis.ex2Loads||0)+1;module.exports=['ex2',ex2Loads]",
        "node_modules/cond/package.json": json.dumps({"name": "cond", "exports": {".": {"import": "./imp.mjs", "require": "./req.cjs"}}}),
        "node_modules/cond/imp.mjs": "export default 'cond-import'",
        "node_modules/cond/req.cjs": "module.exports='cond-require'",
        "node_modules/condOnlyImport/package.json": json.dumps({"name": "condOnlyImport", "exports": {".": {"import": "./imp.mjs"}}}),
        "node_modules/condOnlyImport/imp.mjs": "export default 'cond-only-import'",
        "node_modules/ext2/package.json": '{"name":"ext2"}',
        "node_modules/ext2/sub": "module.exports='ext2-sub'",
        "node_modules/ext2/sub.js": "module.exports='ext2-sub-js'",
        "node_modules/pat/package.json": json.dumps({"name": "pat", "exports": {"./*": "./lib/*.js"}}),
        "node_modules/pat/lib/sub": "module.exports='pat-sub'",
        "node_modules/exact/package.json": json.dumps({"name": "exact", "exports": {"./sub?q": "./lib.js"}}),
        "node_modules/exact/lib.js": "module.exports='exact-lib'",
        "node_modules/patsuffix/package.json": json.dumps({"name": "patsuffix", "exports": {"./*": "./lib/*.js?fixed"}}),
        "node_modules/patsuffix/lib/sub": "module.exports='patsuffix-sub'",
    },
    "sys-builtin-deprecation": {
        "main.mjs": r"""
import { spawnSync } from 'node:child_process';

function run(args) {
  const res = spawnSync(process.execPath, args, { encoding: 'utf8' });
  const stderr = res.stderr.replace(/\(node:\d+\)/g, '(node:PID)').replace(/Use `[^`]+ --trace-deprecation \.\.\.`/g, 'Use `EXE --trace-deprecation ...`');
  return { status: res.status, stdout: res.stdout.trim(), stderr: stderr.trim() };
}

// 1. Metadata & resolve without loading sys: zero warnings
console.log('meta', JSON.stringify(run(['-e', `
  const m = require('node:module');
  const warnings = [];
  process.on('warning', w => warnings.push({ name: w.name, code: w.code, message: w.message }));
  console.log(JSON.stringify({
    isBuiltinSys: m.isBuiltin('sys'),
    isBuiltinNodeSys: m.isBuiltin('node:sys'),
    inBuiltinModules: m.builtinModules.includes('sys'),
    resolveSys: require.resolve('sys'),
    resolveNodeSys: require.resolve('node:sys'),
  }));
  process.on('beforeExit', () => console.log('warnings', warnings.length));
`])));

// 2. CJS require('sys') & repeated require('node:sys'): identity + single DEP0025
console.log('cjs', JSON.stringify(run(['-e', `
  const warnings = [];
  process.on('warning', w => warnings.push({ name: w.name, code: w.code, message: w.message }));
  const util = require('node:util');
  const s1 = require('sys');
  const s2 = require('node:sys');
  const s3 = require('sys');
  process.on('beforeExit', () => {
    console.log(JSON.stringify({ same1: s1 === util, same2: s2 === util, same3: s3 === util, warnings }));
  });
`])));

// 3. ESM default import: identity + single DEP0025
console.log('esm', JSON.stringify(run(['--input-type=module', '-e', `
  import util from 'node:util';
  const warnings = [];
  process.on('warning', w => warnings.push({ name: w.name, code: w.code, message: w.message }));
  const s1 = (await import('sys')).default;
  const s2 = (await import('node:sys')).default;
  process.on('beforeExit', () => {
    console.log(JSON.stringify({ same1: s1 === util, same2: s2 === util, warnings }));
  });
`])));

// 4. --no-deprecation suppresses DEP0025
console.log('nodep', JSON.stringify(run(['--no-deprecation', '-e', `
  const warnings = [];
  process.on('warning', w => warnings.push({ name: w.name, code: w.code, message: w.message }));
  const same = require('sys') === require('node:util');
  process.on('beforeExit', () => {
    console.log(JSON.stringify({ same, warnings }));
  });
`])));

// 5. Worker thread: identity + single DEP0025
console.log('worker', JSON.stringify(run(['-e', `
  const { Worker } = require('node:worker_threads');
  const w = new Worker(\`
    const { parentPort } = require('node:worker_threads');
    const warnings = [];
    process.on('warning', w => warnings.push({ name: w.name, code: w.code, message: w.message }));
    const same = require('sys') === require('node:util') && require('node:sys') === require('util');
    setImmediate(() => parentPort.postMessage({ same, warnings }));
  \`, { eval: true });
  w.on('message', msg => console.log(JSON.stringify(msg)));
`])));
""",
    },
    "circular-exports-prototype-restore": {
        "__entry__": "main.cjs",
        "a.cjs": "require('./b.cjs');\nexports.done = true;\n",
        "b.cjs": "const a = require('./a.cjs');\nvoid a.early;\nvoid a[Symbol('s')];\nvoid a.__esModule;\nmodule.exports = a;\n",
        "custom_a.cjs": "const proto = { tag: 'custom' };\nrequire('./custom_b.cjs');\nObject.setPrototypeOf(exports, proto);\nexports.ok = true;\n",
        "custom_b.cjs": "const ca = require('./custom_a.cjs');\nvoid ca.earlyCustom;\nmodule.exports = ca;\n",
        "replaced_a.cjs": "const rb = require('./replaced_b.cjs');\nmodule.exports = { b: rb };\n",
        "replaced_b.cjs": "const ra = require('./replaced_a.cjs');\nmodule.exports = { a: ra };\n",
        "frozen_a.cjs": "require('./frozen_b.cjs');\nObject.freeze(exports);\n",
        "frozen_b.cjs": "const fa = require('./frozen_a.cjs');\nvoid fa.earlyFrozen;\nmodule.exports = fa;\n",
        "null_a.cjs": "module.exports = Object.create(null);\nrequire('./null_b.cjs');\nmodule.exports.ok = 1;\n",
        "null_b.cjs": "const na = require('./null_a.cjs');\nvoid na.earlyNull;\nmodule.exports = na;\n",
        "child.cjs": r"""
const warnings = [];
process.on('warning', w => warnings.push([w.name, w.message]));

// 1. Standard circular require: early warns, prototype restored, late does NOT warn
const a = require('./a.cjs');
console.log('std', a === require('./b.cjs'), Object.getPrototypeOf(a) === Object.prototype, a.done);
void a.late;

// 2. Custom prototype set during load is preserved (not clobbered by restore)
const ca = require('./custom_a.cjs');
console.log('custom', ca.tag, ca.ok);

// 3. Replaced module.exports: old exports held by b still warns on non-existent prop
const ra = require('./replaced_a.cjs');
console.log('replaced', Object.getPrototypeOf(ra) === Object.prototype, !ra.b.a.missing);

// 4. Frozen exports during load does not throw on restore
const fa = require('./frozen_a.cjs');
console.log('frozen', Object.isFrozen(fa));

// 5. Object.create(null) exports does not warn or throw
const na = require('./null_a.cjs');
console.log('null', Object.getPrototypeOf(na) === null, na.ok);

setImmediate(() => console.log('warnings', JSON.stringify(warnings)));
""",
        "main.cjs": r"""
const { spawnSync } = require('node:child_process');
const res = spawnSync(process.execPath, [require.resolve('./child.cjs')], { encoding: 'utf8' });
const stderr = res.stderr.replace(/\(node:\d+\)/g, '(node:PID)').replace(/Use `[^`]+ --trace-warnings \.\.\.`/g, 'Use `EXE --trace-warnings ...`');
console.log(JSON.stringify({ status: res.status, stdout: res.stdout.trim(), stderr: stderr.trim() }));
""",
    },
})
