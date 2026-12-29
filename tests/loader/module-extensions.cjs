'use strict';
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
fs.mkdirSync('local');
for (const id of ['a.b.comp', 'b.comp', '.b.comp', '.comp', 'user.extra', 'local/index.extra']) {
  fs.writeFileSync(id, 'module.exports = "default"');
}
const stat = Module._stat;
const observed = new Set();
Module._stat = function (name) {
  if (name.endsWith('.extra')) observed.add(path.relative(process.cwd(), name));
  return stat(name);
};
process.on('warning', (warning) => console.log(warning.name, warning.code, warning.message));
for (const ext of ['.comp', '.b.comp', '.extra']) {
  require.extensions[ext] = function (mod, file) {
    mod.exports = [ext, path.basename(file), mod.loaded, mod.parent === module];
  };
}
for (const req of ['./a', './a.b', './.b.comp', './.comp', './b', './user', './local']) {
  console.log(req, JSON.stringify(require(req)));
}
console.log(JSON.stringify([...observed].sort()));
delete require.extensions['.extra'];
delete require.cache[path.resolve('user.extra')];
Module._pathCache = Object.create(null);
try {
  require('./user');
} catch (e) {
  console.log(e.name, e.code);
}
