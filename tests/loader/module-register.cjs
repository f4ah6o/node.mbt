'use strict';
const { register, registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');
const { writeSync, writeFileSync } = require('node:fs');
const log = (...values) => writeSync(1, JSON.stringify(values) + '\n');
writeFileSync(
  'rewrite.mjs',
  `
import {readFileSync,writeSync} from 'node:fs';
export function resolve(id, context, next) {
  writeSync(1, JSON.stringify(['async',id,context.parentURL])+'\\n');
  return next(id);
}
export function load(url, context, next) {
  if (url.endsWith('.cjs')) return {format:'commonjs', source:readFileSync(new URL(url)), shortCircuit:true};
  return next(url);
}
`
);
writeFileSync(
  'caller.cjs',
  `
const list = [];
for (const name of ['alias','./real.cjs','assert','node:assert','invalid-alias']) {
  try { list.push([name,require.resolve(name)]); }
  catch(e) { list.push([name,e.name,e.code]); }
}
module.exports = list;
`
);
writeFileSync('real.cjs', "throw new Error('resolution must not evaluate the dependency')");
register(pathToFileURL('rewrite.mjs'));
const hook = registerHooks({
  resolve(id, context, next) {
    log('sync', id, context.parentURL, [...context.conditions].includes('require'));
    if (id === 'alias') return { url: pathToFileURL('real.cjs').href, shortCircuit: true };
    return next(id);
  },
});
import('./caller.cjs').then((ns) => {
  hook.deregister();
  log('result', ns.default);
});
