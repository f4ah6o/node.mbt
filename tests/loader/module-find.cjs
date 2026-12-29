'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { findPackageJSON: find } = require('node:module');
const put = (id, value = '') => {
  fs.mkdirSync(path.dirname(id), { recursive: true });
  fs.writeFileSync(id, value);
};
put('app/package.json', '{"name":"self","exports":"./lib/root.js"}');
put('app/lib/root.js');
put('app/lib/a b.cjs');
put('app/src/pkg/package.json', '{"type":"module"}');
put('app/src/pkg/index.js');
put('app/node_modules/example/package.json', '{"name":"example","exports":"./inside/entry.mjs"}');
put('app/node_modules/example/inside/entry.mjs');
put('app/node_modules/example/inside/package.json', '{}');
put('app/node_modules/@scope/pkg/package.json', '{}');
put('app/node_modules/@scope/pkg/index.cjs');
put('app/node_modules/plain/index.js');
put('app/bad/package.json', '{broken');
put('app/bad/a.js');
put('no-manifest/lib/empty.js');
fs.symlinkSync('src/pkg', 'app/alias');
const pathOf = (s) => path.resolve('app', s);
const urlOf = (s) => pathToFileURL(pathOf(s));
const base = pathOf('lib/root.js');
const clean = (x) => (typeof x === 'string' ? x.replaceAll(process.cwd(), '<cwd>') : x);
function test(name, ...args) {
  try {
    console.log(JSON.stringify([name, 'ok', clean(find(...args))]));
  } catch (e) {
    console.log(JSON.stringify([name, e.name, e.code, clean(e.message), clean(e.url)]));
  }
}
console.log(JSON.stringify(['shape', find?.name, find?.length]));
test('no-args');
for (const [i, v] of [
  null,
  false,
  0,
  {},
  [],
  Symbol('s'),
  () => {},
  undefined,
  './app/lib/root.js',
  'bad',
].entries())
  test('base-' + i, '', v);
const cases = [
  undefined,
  null,
  42,
  Symbol('id'),
  {},
  [],
  '',
  '.',
  '..',
  '../',
  './root.js',
  './missing.js',
  './root.js?hi=1#top',
  './a b.cjs',
  '../src/pkg',
  '../src/pkg/',
  '../src/pkg/index.js',
  '../node_modules/example/inside/entry.mjs',
  '../alias/index.js',
  '../node_modules/plain/index.js',
  '../bad/a.js',
  'self',
  'self/hidden',
  'example',
  'example/here',
  '@scope/pkg',
  '@scope/pkg/nested',
  'plain',
  'does-not-exist',
  '@',
  '@scope',
  '@scope/',
  'a%b',
  'a\\b',
  'node:fs',
  'fs',
  'data:text/javascript,1',
  './%2F',
  './%5C',
  './%GG',
  pathOf('lib/root.js'),
  urlOf('src/pkg/index.js'),
  urlOf('src/pkg/index.js').href,
  urlOf('../no-manifest/lib/empty.js').href,
  urlOf('src/pkg').href,
];
for (const [i, id] of cases.entries()) {
  for (const [j, parent] of [
    base,
    urlOf('lib/root.js'),
    urlOf('lib/root.js').href,
    urlOf('lib/').href,
    'data:text/javascript,1',
    undefined,
  ].entries())
    test(i + '-' + j, id, parent);
}
