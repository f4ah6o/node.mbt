'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { findPackageJSON } = require('node:module');
const clean = (x) => (typeof x === 'string' ? x.replaceAll(process.cwd(), '<cwd>') : x);
// Use the warning event so the full deprecation text and code can be
// compared without a process-specific stderr prefix.
process.on('warning', (w) => console.log(JSON.stringify([w.name, w.code, clean(w.message)])));
(async () => {
  const names = [
    'none',
    'missing',
    'main',
    'main-slash',
    'main-dot',
    'has-index',
    'no-index',
    'mapped',
    'condition',
    'broken',
  ];
  const mains = [
    undefined,
    undefined,
    './no/such',
    'folder/',
    '.',
    'abc',
    './no',
    'ignored',
    'ignored',
    'ignored',
  ];
  for (const [i, id] of names.entries()) {
    const dir = path.join('node_modules', id);
    fs.mkdirSync(dir, { recursive: true });
    const meta = { name: id, main: mains[i] };
    if (id === 'mapped') meta.exports = './src.js';
    if (id === 'condition') meta.exports = { import: './src.js' };
    if (id !== 'none')
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        id === 'broken' ? '{broken' : JSON.stringify(meta)
      );
    if (id === 'has-index') fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports=5');
    for (const [j, fn] of [
      () => findPackageJSON(id, __filename),
      async () => (await import(id)).default,
      () => require(id),
    ].entries()) {
      try {
        console.log(JSON.stringify([id, j, 'ok', clean(await fn())]));
      } catch (e) {
        console.log(
          JSON.stringify([
            id,
            j,
            e.name,
            e.code,
            clean(e.message),
            clean(e.url),
            clean(e.path),
            clean(e.requestPath),
          ])
        );
      }
    }
  }
})();
