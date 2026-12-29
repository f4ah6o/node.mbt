'use strict';
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
fs.mkdirSync('sub');
fs.writeFileSync('unit.js', 'module.exports = {id: ++globalThis.loads};');
fs.writeFileSync('sub/unit.js', 'module.exports = {id: ++globalThis.loads};');
fs.writeFileSync('other.js', "module.exports = require('./unit');");
fs.writeFileSync('sub/other.js', "module.exports = require('./unit');");
fs.writeFileSync(
  'fail.js',
  "if (++globalThis.tryCount < 2) throw new Error('first'); module.exports = tryCount"
);
globalThis.loads = 0;
globalThis.tryCount = 0;
const oldResolve = Module._resolveFilename;
const resolutions = [];
Module._resolveFilename = function (id, parent, ...rest) {
  resolutions.push([id, path.relative(process.cwd(), parent.filename)]);
  return oldResolve.call(this, id, parent, ...rest);
};
const first = require('./unit');
console.log(
  require('./unit') === first,
  require('./other') === first,
  require('./sub/other') === first
);
delete require.cache[path.resolve('unit.js')];
console.log(require('./unit').id, require('./other').id);
try {
  require('./fail');
} catch (e) {
  console.log(e.message);
}
console.log(require('./fail'), require('./fail'));
console.log(JSON.stringify(resolutions));

// An alias resolved to an existing module only hits the filename cache.
// A newly loaded module also populates the directory-relative lookup.
fs.writeFileSync('cold.js', 'module.exports = { id: ++globalThis.loads };');
for (const id of ['unit', 'cold']) {
  const alias = id + '-alias';
  const filename = path.resolve(id + '.js');
  let hits = 0;
  Module._resolveFilename = function (name, ...rest) {
    if (name === alias) {
      hits++;
      return filename;
    }
    return oldResolve.call(this, name, ...rest);
  };
  const first = require(alias);
  console.log(id, require(alias) === first, hits);
  Module._resolveFilename = oldResolve;
  for (const evict of [false, true]) {
    if (evict) delete require.cache[filename];
    try {
      console.log(id, evict, require(alias) === first);
    } catch (e) {
      console.log(id, evict, e.code, e.requireStack.length);
    }
  }
}
