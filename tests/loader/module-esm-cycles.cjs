'use strict';
const { mkdirSync, writeFileSync } = require('node:fs');
const norm = value => typeof value === 'string' ? value.replaceAll(process.cwd(), '<cwd>') : value;

async function cycle(name, files, entry, esm) {
  mkdirSync(name);
  for (const [key, text] of Object.entries(files)) writeFileSync(name + '/' + key, text);
  const spec = './' + name + '/' + entry;
  try {
    const result = esm ? await import(spec) : require(spec);
    console.log(name, 'return', typeof result);
  } catch (e) {
    console.log(name, e.name, e.code, norm(e.message));
  }
}

(async () => {
  const mixed = {
    'a.mjs': 'import "./b.cjs"; export default 42;',
    'b.cjs': 'module.exports = require("./a.mjs");',
  };
  await cycle('require-a', mixed, 'a.mjs', false);
  await cycle('require-b', mixed, 'b.cjs', false);
  await cycle('import-a', mixed, 'a.mjs', true);
  await cycle('nested', {
    'a.mjs': 'import "./b.cjs";',
    'b.cjs': 'require("./c.mjs");',
    'c.mjs': 'import "./a.mjs";',
  }, 'a.mjs', true);
  await cycle('pure', {
    'a.mjs': 'import "./b.mjs"; export default 7;',
    'b.mjs': 'import "./a.mjs";',
  }, 'a.mjs', false);
})().catch(e => { console.error(e); process.exitCode = 1; });
