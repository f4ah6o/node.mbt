"""Unchanged TypeScript inputs on the public CLI and module API."""

CASES = {
    "cjs": {
        "main.cts": """type Pair = readonly [number,number]
const xs: Pair = [2,3]
const {add} = require('./sum.ts')
console.log(process.features.typescript,process.versions.amaro,require.main===module,add(...xs))
console.log(require('./sum.ts')===require('./sum.ts'),Object.hasOwn(require.extensions,'.ts'))
try {require('./sum')} catch(e){ console.log(e.code) }
""",
        "sum.ts": "exports.add=(a:number,b:number):number => a+b",
    },
    "module": {
        "main.mts": """import type { Hidden } from './types.ts'
import use, {number} from './dependency.ts'
const value: Hidden = await Promise.resolve(use(number))
console.log(import.meta.main,import.meta.filename.endsWith('/main.mts'),value)
console.log(use === (await import('./dependency.ts')).default)
""",
        "dependency.ts": """export const number: number = 42
export default function render<T>(item:T): string { return '値:' + String(item) }
""",
    },
    "package-scope": {
        "main.ts": """import { number } from './number.mts'
import legacy from './user.cts'
console.log(import.meta.main,number,legacy('É'))
""",
        "package.json": '{"type":"module"}',
        "number.mts": "export const number:number = 2",
        "user.cts": "module.exports = (s:string) => s.toUpperCase()",
    },
    "require-esm": {
        "main.cjs": "const m=require('./math.mts');console.log(m.x,m.default(12),m.__esModule)",
        "math.mts": "export const x: number = 7; export default (a:number) => a*x",
    },
    "unsupported": {
        "main.cjs": """for(const id of ['./broken.ts','./enum.cts','./enum.cts','public-package']){
 try { require(id) } catch(e) { console.log(e.name, e.code) }
}
""",
        "broken.ts": "let error: = 1",
        "enum.cts": "enum Color {Red,Blue}",
        "node_modules/public-package/package.json": '{"main":"main.ts"}',
        "node_modules/public-package/main.ts": "module.exports = 3 as number",
    },
    "public-api": {
        "main.mjs": r"""import {stripTypeScriptTypes as strip} from 'node:module'
for (const args of [
 ['const x: number = 2;'],['type T = 7;\nconst x:T = 7',{sourceUrl:'typed.ts'}],
 ['class A {constructor(public x:string){}}'],['const x: = 1'],[null],['',[]],
 ['',{mode:'transform'}],['',{sourceMap:true}],['',{sourceUrl:1}]
]) try {console.log(JSON.stringify(strip(...args)))}catch(e){console.log(e.name,e.code)}
""",
        "__flags__":["--no-warnings"]
    },
    "typed-input": {
        "__entry__":"-e", "__flags__":["--input-type=module-typescript"],
        "__args__":["const n:number=4;console.log(await Promise.resolve(n+7))"],
    },
    "inferred-eval": {"__entry__":"-p", "__args__":["(42 as number) + 1"]},
    "inferred-stdin": {"__entry__":"-", "__stdin__":"const n:number=3; console.log(n)"},
    "no-strip": {
        "main.cjs": """console.log(process.features.typescript)
try {require('./num.ts')} catch(e) { console.log(e.name) }
""",
        "num.ts": "const n:number=2; module.exports=n",
        "__flags__":["--no-strip-types"],
    },
    "js-single-evaluation": {
        "__entry__":"-e",
        "__args__":["console.log('before');try{throw new SyntaxError('from guest')}catch(e){console.log(e.message)}"]
    }
}
for files in CASES.values():
    files["__timeout__"] = 75
