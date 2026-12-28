'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const cwd = path.resolve('tree/base');
for (const name of ['a/x/b/data.txt', 'a/x/z/data.txt', 'a/k/b/c/data.txt',
  'a/empty/.hold', 'a/f.txt', 'a/.hidden', 'target/b/u.txt', 'loop/a/b/f', 'other']) {
  const file = path.join(cwd, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
}
fs.symlinkSync('target', path.join(cwd, 'link'), 'dir');
fs.symlinkSync('../..', path.join(cwd, 'loop/a/b/c'), 'dir');
fs.symlinkSync('../target', path.join(cwd, 'a/m'), 'dir');

// Change sibling order so repeated visits to a parent cannot depend on which
// child happens to be returned first by the filesystem.
const sync = fs.readdirSync;
const asyncRead = fsp.readdir;
const visited = new Set();
function order(mode, file, entries) {
  if (path.resolve(file) === path.join(cwd, 'a')) {
    visited.add(mode);
    entries.reverse();
  }
  return entries;
}
fs.readdirSync = (file, opts) => order('sync', file, sync(file, opts));
fsp.readdir = async (file, opts) => order('async', file, await asyncRead(file, opts));

function describe(entry) {
  if (typeof entry === 'string') return entry;
  const loc = path.relative(cwd, path.join(entry.parentPath, entry.name)) || '.';
  return [loc, entry.isDirectory(), entry.isSymbolicLink()];
}
async function run() {
  for (const pattern of ['a/**/..', 'a/!(m)/**/../*', 'a/!(m)/**/../*/*',
    'a/empty/**/..', 'a/**/../../*', 'a/**/b/**/..', 'loop/**/b/c/*',
    'loop/**/b/c/**', '**/link/**', '**/*', 'link/**', '../**']) {
    for (const withFileTypes of [false, true]) {
      const options = { cwd, withFileTypes };
      if (pattern === '../**') options.maxDepth = 0;
      const matches = fs.globSync(pattern, options);
      const callback = await promisify(fs.glob)(pattern, options);
      const promise = [];
      for await (const item of fsp.glob(pattern, options)) promise.push(item);
      console.log(JSON.stringify([pattern, withFileTypes,
        ...[matches, callback, promise].map(list => list.map(describe).sort())]));
    }
  }
  assert.ok(visited.has('sync') && visited.has('async'));
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
