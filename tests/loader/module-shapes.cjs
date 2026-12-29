'use strict';
const { createRequire, _resolveFilename, _resolveLookupPaths } = require('node:module');
const { pathToFileURL } = require('node:url');
const fmt = (val) => (typeof val === 'string' ? val.replaceAll(process.cwd(), '<cwd>') : val);
const inputs = [
  undefined,
  null,
  true,
  false,
  3,
  0,
  12n,
  Symbol('id'),
  {},
  [],
  () => {},
  '',
  './',
  'relative',
  '../a',
  'node:mystery',
  'file://remote/path',
  'file:///tmp/%2F',
  'file::',
  'file:',
  '/absolute.js',
  new URL('data:,hello'),
  pathToFileURL(__filename),
];
for (const [name, fn] of Object.entries({
  create: (v) => [typeof createRequire(v)],
  resolve: (v) => require.resolve(v),
  paths: (v) => require.resolve.paths(v)?.length,
  request: (v) => require(v),
  module: (v) => module.require(v),
  builtin: (v) => process.getBuiltinModule(v) !== undefined,
  resolveFile: (v) => _resolveFilename(v, module),
  lookup: (v) => _resolveLookupPaths(v, module)?.length,
}))
  for (const [i, v] of inputs.entries()) {
    try {
      console.log(JSON.stringify([name, i, 'ok', fmt(fn(v))]));
    } catch (e) {
      console.log(JSON.stringify([name, i, e.name, e.code, fmt(e.message)]));
    }
  }
