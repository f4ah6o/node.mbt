"""Exact CLI behavior with a small, explicit, synthetic NODE_OPTIONS."""
CASES = {
    "preload": {
        "main.cjs": "console.log(global.a.join(' '),JSON.stringify(process.execArgv))",
        "first file.cjs": "global.a=['first']",
        "last.cjs": "global.a.push('last')",
        "later.mjs": "a.push('esm')",
        "__node_options__": '-r "./first file.cjs" --import=./later.mjs',
        "__flags__": ["--require", "./last.cjs"],
    },
    "condition": {
        "main.cjs": "console.log(require('pkg'),process.execArgv.length)",
        "node_modules/pkg/package.json": '{"exports":{"browser":"./browser.cjs","default":"./server.cjs"}}',
        "node_modules/pkg/browser.cjs": "module.exports='custom'",
        "node_modules/pkg/server.cjs": "module.exports='default'",
        "__node_options__": "--conditions=browser",
    },
    "override": {
        "main.mjs": "console.log(process.features.typescript,process.features.require_module,process.execArgv.join('|'))",
        "__node_options__": "--no-strip-types --no-experimental-require-module",
        "__flags__": ["--strip-types", "--experimental-require-module"],
    },
    "disable-warning": {
        "main.cjs": """process.on('warning',w=>console.log('emitted',w.code))
process.emitWarning('notice',{code:'TEST1'})
setImmediate(()=>console.log('done'))""",
        "__node_options__": "--disable-warning=TEST1",
    },
    "allowed-set": {
        "main.cjs": """const flags=process.allowedNodeEnvironmentFlags
for(const k of ['--no-warnings','--conditions=test','--enable_source_maps','require','r','--require=key','-r','-e','--eval','--experimental-test-module-mocks','--test-only',null])console.log(k,flags.has(k))
flags.add('--invalid');flags.delete('--require');flags.clear()
console.log(flags.has('--invalid'),flags.has('--require'))
"""
    },
    "eval-builtins": {
        "__entry__":"-e",
        "__args__":["""const desc = Object.getOwnPropertyDescriptor(globalThis,'fs')
console.log(typeof desc.get,typeof desc.set,desc.enumerable,fs===require('node:fs'),path.sep)
fs=3;console.log(fs,Object.prototype.propertyIsEnumerable.call(globalThis,'fs'))"""]
    },
    "module-eval": {
        "__entry__":"-e", "__flags__":["--input-type=module"],
        "__args__":["console.log(typeof fs,typeof module,typeof require,typeof globalThis['node:test'])"]
    },
    "stdin-scope": {"__entry__":"-", "__stdin__":"console.log(typeof fs,typeof module,typeof require)"},
    "private-packages": {
        "main.cjs": """for (const id of ['@private/a','public/composite.ts','@private/a/node_modules/b/result.ts']) {
 try { console.log(id,require(id)) } catch(e){ console.log(id,e.code) }
}""",
        "node_modules/@private/a/package.json": '{"main":"./a.ts","private":true}',
        "node_modules/@private/a/a.ts": "module.exports=123 as number",
        "node_modules/@private/a/node_modules/b/package.json": '{"private":false}',
        "node_modules/@private/a/node_modules/b/result.ts": "module.exports=1 as number",
        "node_modules/public/package.json": '{"private":false}',
        "node_modules/public/composite.ts": "module.exports=2 as number",
        "__flags__":["--no-warnings","--experimental-strip-private-modules"], "__timeout__":80
    },
}
