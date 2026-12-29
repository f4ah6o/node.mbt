'use strict';
const { writeFileSync } = require('node:fs');
const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');
const as = type => ({ with: { type } });
const say = (...values) => console.log(JSON.stringify(values).replaceAll(process.cwd(), '<cwd>'));
const attempts = new Map();
async function observe(url, options) {
  try {
    const ns = await import(url, options);
    const prev = attempts.get(ns) ?? attempts.size;
    attempts.set(ns, prev);
    say(url, options, 'ok', prev, Object.keys(ns), url === 'node:fs' ? null : ns.default);
  } catch (e) { say(url, options, e.name, e.code, e.message); }
}

writeFileSync('source.mjs', 'globalThis.calls = (globalThis.calls ?? 0) + 1; export default calls;');
writeFileSync('value.json', '\ufeff{"value":[3]}');
writeFileSync('bytes.bin', Buffer.from([239, 187, 191, 97, 0, 98, 255, 10]));
writeFileSync('both.mjs', `
  import code from './source.mjs';
  import plain from './source.mjs' with {type:'text'};
  import json from './value.json' with {type:'json'};
  import raw from './value.json' with {type:'text'};
  export default [code, plain, raw, json];
`);
(async () => {
  for (const url of ['./source.mjs', './value.json', './bytes.bin', 'node:fs',
                     'data:application/json,%5B8%5D', 'data:text/javascript,export%20default%209']) {
    for (const options of [
      as('text'), undefined, as('json'), as('javascript'), as('unknown'),
      { with: { type: 'text', extra: 'yes' } }, { with: { extra: 'value' } }, as('text'), as('json'),
    ]) await observe(url, options);
  }
  await observe('./both.mjs');
  const url = pathToFileURL('value.json').href;
  const hook = registerHooks({
    resolve(id, context, next) {
      if (id === 'redirect') return { url, shortCircuit: true, importAttributes: { type: 'json' } };
      return next(id, context);
    },
  });
  try { await observe('redirect', as('text')); }
  finally { hook.deregister(); }
  say('calls', globalThis.calls);
})().catch(error => { console.error(error); process.exitCode = 1; });
