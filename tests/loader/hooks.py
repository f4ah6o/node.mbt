"""Synchronous customization of a real CJS/ESM graph, including its entry."""
import json

TRACE = """require('node:module').registerHooks({
  resolve(id,ctx,next){
    const out = next(id)
    console.log('R',id.replace(process.cwd(),'~'),JSON.stringify(ctx).replace(process.cwd(),'~'),
                JSON.stringify(out).replace(process.cwd(),'~'))
    return out
  },
  load(url,ctx,next){
    const out=next(url)
    console.log('L',url.replace(process.cwd(),'~'),JSON.stringify(ctx),out.format,typeof out.source)
    return out
  }
})"""
CASES = {
    "virtual-cjs-esm": {
        "main.cjs": """const {registerHooks}=require('node:module')
const {createRequire}=require('module')
const seen=[]
const h=registerHooks({
 resolve(id,ctx,next){
  if (id.startsWith('virtual:')) return {url:id,shortCircuit:true}
  return next(id)
 },
 load(url,ctx,next){
  seen.push([url.split('/').at(-1),ctx.conditions[0]])
  if (url==='virtual:counter') return {shortCircuit:true, format:'commonjs',
    source:Buffer.from('module.exports = { value: 30 }')}
  if (url==='virtual:answer') return {shortCircuit:true, format:'module',
    source:'import counter from "virtual:counter"; export default counter.value + 12'}
  return next(url)
 }
})
const first=require('virtual:counter')
console.log(first===require('virtual:counter'), first.value)
import('virtual:answer').then(m=>{
 console.log(m.default, JSON.stringify(seen))
 h.deregister()
 try { require('virtual:missing') } catch(e){ console.log(e.code) }
})
"""
    },
    "query-and-builtins": {
        "main.mjs": """import {registerHooks,createRequire} from 'node:module'
const h=registerHooks({resolve(s,c,n){
 const r=n(s)
 console.log(s,c.parentURL.split('/').at(-1),r.url,r.format)
 return r
}})
const req=createRequire(new URL('?variant#item',import.meta.url))
for (const s of ['path','node:fs','node:sqlite','node:test']) console.log(req.resolve(s),typeof req(s))
h.deregister()
"""
    },
    "conditions-and-chains": {
        "main.mjs": """import {registerHooks,createRequire} from 'node:module'
const req=createRequire(import.meta.url)
const a=registerHooks({resolve(s,c,n){
 console.log('inner',s,c.conditions.join(','))
 return n(s)
}})
const b=registerHooks({resolve(s,c,n){
 console.log('outer',s)
 return n(s,{conditions:['worker']})
}})
console.log(import.meta.resolve('package').split('/').at(-1))
console.log(req('package'),(await import('package')).default)
b.deregister()
b.deregister()
console.log(import.meta.resolve('package').split('/').at(-1))
a.deregister()
""",
        "node_modules/package/package.json": json.dumps({
            "exports": {"worker": "./worker.cjs", "default": "./main.cjs"}}),
        "node_modules/package/worker.cjs": "module.exports='worker'",
        "node_modules/package/main.cjs": "module.exports='normal'",
    },
    "virtual-json": {
        "main.mjs": """import {registerHooks} from 'node:module'
registerHooks({
 resolve(s,c,next) {
   if (s!=='config') return next(s)
   console.log('R',JSON.stringify(c.importAttributes))
   return {shortCircuit:true,url:'virtual:settings',format:'json'}
 },
 load(url,c,next) {
   if(url!=='virtual:settings') return next(url)
   console.log('L',JSON.stringify(c.importAttributes))
   const bytes=new TextEncoder().encode('!{"k":8}.')
   return {shortCircuit:true,format:'json',source:bytes.subarray(1,-1)}
 }
})
const a=await import('config',{with:{type:'json'}})
const b=await import('config',{with:{type:'json'}})
console.log(a.default.k,a===b)
"""
    },
    "resolve-no-short-circuit": {
        "main.cjs": """const {registerHooks}=require('module')
for (const resolve of [42,() => ({url:'node:path'}),() => ({url:5,shortCircuit:true})]) {
 let hook
 try { hook=registerHooks({resolve}); require('alias') }
 catch(e) {console.log(e.name,e.code)}
 finally {hook?.deregister()}
}
console.log(typeof require('path').basename)
"""
    },
    "retry-and-cache": {
        "main.cjs": """const {registerHooks}=require('module')
let n=0
const h=registerHooks({load(u,c,next){
 if(!u.endsWith('child.cjs'))return next(u)
 const result=next(u)
 if(n++===0)throw new Error('retry')
 return {...result,source:result.source+';exports.counter='+n}
}})
for(let i=0;i<3;i++){
 try {console.log(require('./child.cjs').counter)}
 catch(e){console.log(e.message)}
}
delete require.cache[require.resolve('./child.cjs')]
console.log(require('./child.cjs').counter)
h.deregister()
""",
        "child.cjs": "exports.name='value'",
    },
}
for flag in ("--require","--import"):
    for ext, source in (("cjs","console.log(require.main===module,process.mainModule===module,module.id)"),
                        ("mjs","console.log(import.meta.main)")):
        CASES[f"{flag[2:]}-entry-{ext}"] = {
            f"entry.{ext}":source, "preload.cjs":TRACE, "__flags__":[flag,"./preload.cjs"]
        }
