'use strict';
const { writeFileSync: put } = require('node:fs');
const events = globalThis.events = [];
const cases = {
  literal: 'exports.a=10; exports.missing=undefined; exports["a-b"]=11; exports["__proto__"]=12; exports["\\x00x"]=13;',
  object: 'module.exports={a:1,b:2,fun(){return 3},get hidden(){return 4}};',
  dynamic: 'const k="prefix"; exports[k+"Suffix"]=3; Object.assign(exports,{z:8});',
  getter: `
    Object.defineProperty(exports, 'immutable', {value:41});
    Object.defineProperty(exports, 'side', {enumerable:true,get(){events.push('side');return 4}});
    exports.dead=0;
    Object.defineProperty(exports, 'dead', {get(){events.push('error');throw Error('boom')}});`,
  proxy: 'module.exports=new Proxy({x:4},{ownKeys(t){events.push("ownKeys");return Reflect.ownKeys(t)}});',
  shadow: 'exports.name=4; exports.default=1; exports["module.exports"]=23; exports.__esModule=false;',
  late: 'exports.x=1; exports.set=()=>exports.x++;',
  absent: 'if(false) exports.unseen=true; module.exports=99;',
  base: 'events.push("base"); exports.left=4; exports.right=5;',
  forward: 'events.push("forward"); module.exports = require("./base.cjs");',
  chain: 'module.exports={...require("./forward.cjs")};',
  cycle: 'exports.loop=1; module.exports = require("./other.cjs");',
  other: 'exports.second=2; module.exports = require("./cycle.cjs");',
  circular: 'exports.start=true; require("./nested.cjs"); exports.end=true;',
  nested: 'exports.b=true; require("./circular.cjs");',
  array: 'module.exports=[1,2];',
  primitive: 'module.exports=false;',
  nothing: 'module.exports=null;',
};
for (const [name, source] of Object.entries(cases)) put(name + '.cjs', source);
function show(value) {
  return typeof value === 'function' ? '<fn>' : value === undefined ? '<undefined>' : value;
}
(async () => {
  for (const name of Object.keys(cases)) {
    const spec = './' + name + '.cjs';
    const ns = await import(spec);
    const keys = Object.keys(ns);
    console.log(name, JSON.stringify([
      keys, ns.default === require(spec), ns['module.exports'] === ns.default,
      keys.filter(k => k !== 'default' && k !== 'module.exports').map(k => [k, show(ns[k])]),
      events.splice(0),
    ]));
    if (name === 'late') {
      ns.set();
      console.log('after mutation', ns.x, ns.default.x);
    }
  }
  put('unlinked.cjs', 'events.push("unlinked"); exports.value = 1;');
  put('invalid.mjs', 'import { missing } from "./unlinked.cjs"; events.push("bad");');
  try { await import('./invalid.mjs'); }
  catch (e) { console.log('invalid', e.name, e.code, JSON.stringify(events.splice(0))); }
  put('one.mjs', 'events.push("one");');
  put('two.cjs', 'events.push("two"); exports.value = 1;');
  put('three.mjs', 'import "./one.mjs"; import { value } from "./two.cjs"; events.push("three "+value);');
  await import('./three.mjs');
  console.log('order', JSON.stringify(events));
})().catch(e => { console.error(e); process.exitCode = 1; });
