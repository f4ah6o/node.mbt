'use strict';
const { registerHooks } = require('node:module');
let serial = 0;
const nextURL = () => 'data:text/javascript,export%20default%201#' + (++serial);
async function probe(name, key, value) {
  const result = name === 'resolve' ?
    { url: nextURL(), format: 'module', shortCircuit: true } :
    { source: 'export default 9', format: 'module', shortCircuit: true };
  result[key] = value;
  const hook = registerHooks({ [name]: () => result });
  try {
    const mod = await import(nextURL());
    console.log(name, key, 'ok', mod.default);
  } catch (e) { console.log(name, key, e.name, e.code, e.message); }
  finally { hook.deregister(); }
}
(async () => {
  for (const [name, keys] of [
    ['resolve', ['url', 'format', 'importAttributes', 'shortCircuit']],
    ['load', ['source', 'format', 'shortCircuit']],
  ]) {
    for (const key of keys)
      for (const value of [undefined, null, 0, 42, '', false, true, [32], {}, Object.create(null), Symbol('x')])
        await probe(name, key, value);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
