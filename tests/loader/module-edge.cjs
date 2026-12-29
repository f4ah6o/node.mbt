'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { findPackageJSON: find } = require('node:module');
function put(f, s = '') {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, s);
}
const clean = (x) => (typeof x === 'string' ? x.replaceAll(process.cwd(), '<cwd>') : x);
function test(index, value, base = __filename) {
  try {
    console.log(JSON.stringify([index, 'ok', clean(find(value, base))]));
  } catch (e) {
    console.log(JSON.stringify([index, e.name, e.code, clean(e.message), clean(e.url)]));
  }
}
put('src/package.json', '{"name":"root","exports":"./entry.js"}');
put('src/entry.js');
put('src/main.ts');
put('src/.hidden');
put('src/deep/index.js');
put('src/sub/package.json', '{"name":"sub"}');
put('src/sub/main');
put('src/bad/package.json', 'not-json');
put('src/dir.test/x');
put('src/has-main/node_modules/package.json', '{"main":"entry"}');
put('src/has-main/node_modules/entry.js');
put('src/has-index/node_modules/index.js');
put('src/has-exports/node_modules/package.json', '{"exports":"./entry.mjs"}');
put('src/has-exports/node_modules/entry.mjs');
put('src/has-empty/node_modules/something/file');
for (const [i, d] of ['none', 'has-empty', 'has-main', 'has-index', 'has-exports'].entries())
  test('empty-' + i, '', path.resolve('src', d, 'a.js'));
const names = [
  '.key',
  '..non',
  '.hidden',
  './.hidden',
  './sub/main',
  './sub/main/',
  './bad/',
  './.',
  './../src',
  './entry',
  './main',
  './not-there/',
  './entry.js/',
  './%2e/entry.js',
  './%5C',
  './%2f',
  './%F9',
  '../src%2Fentry.js',
  'other/hidden',
  '#alias',
  '@scope/any',
  'node:buffer',
  'node:unknown',
  'file://remote/path',
  'https://example.invalid/index.js',
  'pkg?suffix',
  'root?arg',
  '././sub',
  './dir.test',
  '..//src/main.ts',
  new URL('file:///'),
  new URL('node:fs'),
];
for (const [i, s] of names.entries())
  for (const [j, b] of [
    'entry.js',
    'sub/',
    'deep/index.js',
    '../missing.js',
    'bad/thing.js',
  ].entries())
    test(i + '-' + j, s, path.resolve('src', b));
