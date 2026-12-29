'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { findPackageJSON } = require('node:module');
const events = [];
process.on('warning', w => events.push(['warning', w.name, w.message]));
function observe(name, operation) {
  try { events.push([name, 'return', operation()]); }
  catch (e) { events.push([name, e.name, e.code, e.message, e.requireStack, e.path]); }
}
function put(filename, text) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, text);
}
put('lib/package.json', JSON.stringify({ type: 'module' }));
put('lib/entry.js', 'export const data = 42;');
put('lib/entry.cjs', 'module.exports = () => require("./entry.js");');
put('lib/plain.js', 'global.loaded = true;');
put('lib/module.mts', 'export const flag: boolean = false;');
put('outside.mjs', 'export default "other";');
for (const id of ['./outside.mjs', './lib/plain.js', './lib/entry.js', './lib/module.mts']) {
  observe(id, () => require(id));
}
observe('nested', () => require('./lib/entry.cjs')());
for (const name of ['\0name', 'na\0me', './name\0', 'node:fs\0']) {
  observe('load', () => require(name));
  observe('resolve', () => require.resolve(name));
}
for (const [i, source] of [
  'import fs from "node:fs";', 'export default 7;', 'console.log(import.meta.url)',
  'await Promise.resolve(1);', 'const value = ;', 'throw new SyntaxError("unsupported keyword: export");',
].entries()) {
  const id = './input-' + i + '.cjs';
  put(id, source);
  observe(id, () => require(id));
}

// Do not continue to a decoy index when a manifest exists but cannot be read.
put('dir/package.json', '{"main":"alt.js"}');
put('dir/alt.js', 'module.exports = "alternate"');
put('dir/index.js', 'module.exports = "index"');
fs.chmodSync('dir/package.json', 0);
try {
  observe('directory', () => require('./dir'));
  observe('direct', () => require('./dir/index.js'));
  observe('manifest', () => findPackageJSON('./dir/index.js', __filename));
} finally {
  fs.chmodSync('dir/package.json', 0o600);
}
observe('retry', () => require('./dir'));
process.nextTick(() => events.push(['tick', global.loaded]));
Promise.resolve().then(() => events.push(['microtask']));
setImmediate(() => console.log(JSON.stringify(events)));
