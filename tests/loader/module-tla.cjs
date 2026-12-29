'use strict';
const { writeFileSync } = require('node:fs');
const local = value => value.replaceAll(process.cwd(), '<cwd>');
function attempt(load, name) {
  try { console.log('returned', load('./' + name + '.mjs')); }
  catch (e) {
    console.log(name, JSON.stringify([
      e.name, e.code, local(e.message), e.requireStack?.map(local), Object.keys(e),
      Object.getOwnPropertyDescriptor(e, 'requireStack')?.enumerable,
    ]), global.side);
  }
}
writeFileSync('caller.cjs', 'module.exports = id => require(id);');
writeFileSync('async.mjs', 'global.side = "start"; export const data = await 7;');
writeFileSync('nested.mjs', 'import "./async.mjs"; export const data = 4;');
writeFileSync('invalid.mjs', 'import { missing } from "./async.mjs"; await 0;');
writeFileSync('forward.mjs', 'export { missing as name } from "./async.mjs";');
const call = require('./caller.cjs');
for (const name of ['async', 'nested', 'invalid', 'forward']) attempt(call, name);
import('./async.mjs').then(value => {
  console.log('resolved', value.data, global.side);
  attempt(require, 'async');
}).catch(e => { console.error(e); process.exitCode = 1; });
