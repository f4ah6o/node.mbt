'use strict';
const fs = require('node:fs');
const path = require('node:path');
const clean = (x) => (typeof x === 'string' ? x.replaceAll(process.cwd(), '<cwd>') : x);
(async () => {
  const put = (file, contents) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  };
  put(
    'package.json',
    JSON.stringify({
      name: 'self',
      exports: { './missing': './bad.js' },
      imports: { '#missing': './alias.js', '#blocked': null },
    })
  );
  put(
    'node_modules/pkg/package.json',
    JSON.stringify({
      name: 'pkg',
      exports: {
        './missing': './absent.js',
        './dir': './folder',
        './bad': '../outside.js',
        './blocked': null,
      },
    })
  );
  put('node_modules/pkg/folder/index.cjs', '');
  put('node_modules/plain/package.json', '{}');
  put('node_modules/bad/package.json', 'not-json');
  put('inner/package.json', '{"main":"absent.js"}');
  put('sibling/index.js', '');
  const names = [
    '#missing',
    '#not-defined',
    '#blocked',
    'self',
    'self/unknown',
    'self/missing',
    'pkg',
    'pkg/sub',
    'pkg/blocked',
    'pkg/missing',
    'pkg/dir',
    'pkg/bad',
    'plain/missing.js',
    'absent/path',
    'bad/entry.js',
    './missing.js',
    './missing.js?x#top',
    './inner',
    './inner/',
    './sibling',
    './sibling/',
    './invalid%2Fbad',
    '..not-name',
    '.invalid',
  ];
  for (const [i, id] of names.entries())
    for (const [j, fn] of [async () => (await import(id)).default, () => require(id)].entries()) {
      try {
        console.log(JSON.stringify([i + '-' + j, id, 'ok', clean(await fn())]));
      } catch (e) {
        console.log(
          JSON.stringify([
            i + '-' + j,
            id,
            e.name,
            e.code,
            clean(e.message),
            clean(e.url),
            clean(e.path),
            clean(e.requestPath),
            e.requireStack?.length,
          ])
        );
      }
    }
})();
