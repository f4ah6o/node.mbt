// Flags: --experimental-vfs
'use strict';
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const Module = require('node:module');
const { create, MemoryProvider } = require('node:vfs');

const store = new MemoryProvider();
store.writeFileSync('/package.json', '{"type":"module"}');
store.writeFileSync('/one.cjs', 'module.exports = { answer: 42 }');
store.writeFileSync('/two.js', 'export default 2');
store.writeFileSync('/data.json', '{"a":1}');
store.mkdirSync('/pkg');
store.writeFileSync('/pkg/index.js', 'export const value = 3');
const calls = [];
const provider = new Proxy(store, {
  get(target, key) {
    const fn = Reflect.get(target, key, target);
    if (typeof fn !== 'function') return fn;
    return function (path, ...args) {
      calls.push([key, path, ...args]);
      return Reflect.apply(fn, target, [path, ...args]);
    };
  },
});
const volume = create(provider, { emitExperimentalWarning: false });
const root = volume.mount();
const local = Module.createRequire(root + '/parent.cjs');
const stat = file => ['statSync', file, undefined];
const read = (file, encoding) => ['readFileSync', file, encoding];
const canonical = file => [['existsSync', file], ['realpathSync', file]];
function expect(...events) {
  assert.deepEqual(calls.splice(0), events);
}

async function test() {
  const one = root + '/one.cjs';
  const key = one + '\0';
  assert.equal(require.resolve(one), one);
  assert.equal(Module._pathCache[key], one);
  expect(stat('/one.cjs'), ...canonical('/one.cjs'));
  assert.equal(require.resolve(one), one);
  expect();
  const exports = require(one);
  assert.equal(exports.answer, 42);
  expect(read('/one.cjs', 'utf8'));
  assert.equal(local('./one.cjs'), exports);
  // The top-level CommonJS wrapper also has a short-lived stat cache.
  expect(stat('/package.json'), read('/package.json'), stat('/'), ...canonical('/one.cjs'));
  assert.equal(local.resolve('./one.cjs'), one);
  expect();

  // Dropping the path-cache entry within the wrapper still reuses stat.
  delete Module._pathCache[key];
  assert.equal(require.resolve(one), one);
  expect(...canonical('/one.cjs'));
  await Promise.resolve();
  delete Module._pathCache[key];
  assert.equal(require.resolve(one), one);
  expect(stat('/one.cjs'), ...canonical('/one.cjs'));
  assert.equal(local.resolve('./pkg'), root + '/pkg/index.js');
  expect(stat('/'), stat('/pkg'), stat('/pkg.js'), stat('/pkg.json'), stat('/pkg.node'),
    stat('/pkg/package.json'), stat('/pkg/index.js'), ...canonical('/pkg/index.js'));

  const missing = root + '/later.cjs';
  assert.throws(() => require.resolve(missing), { code: 'MODULE_NOT_FOUND' });
  expect(stat('/later.cjs'), stat('/later.cjs.js'), stat('/later.cjs.json'), stat('/later.cjs.node'));
  store.writeFileSync('/later.cjs', 'module.exports = 7');
  assert.equal(require(missing), 7);
  expect(stat('/later.cjs'), ...canonical('/later.cjs'), read('/later.cjs', 'utf8'));

  const data = require(root + '/data.json');
  expect(stat('/data.json'), ...canonical('/data.json'), read('/data.json', 'utf8'));
  const json = await import(pathToFileURL(root + '/data.json').href, { with: { type: 'json' } });
  assert.equal(json.default, data);
  expect(stat('/data.json'), ...canonical('/data.json'), read('/data.json'));
  const other = await import(pathToFileURL(root + '/two.js').href);
  assert.equal(other.default, 2);
  expect(stat('/two.js'), ...canonical('/two.js'), stat('/package.json'),
    read('/package.json'), read('/two.js'));

  volume.unmount();
  assert.equal(Module._pathCache[key], undefined);
  assert.equal(Module._pathCache['./one.cjs\0' + root], undefined);
  assert.equal(require.cache[one], undefined);
  assert.throws(() => local.resolve('./one.cjs'), { code: 'MODULE_NOT_FOUND' });
  expect();
  store.writeFileSync('/one.cjs', 'module.exports = { answer: 43 }');
  assert.equal(volume.mount(), root);
  assert.equal(require(one).answer, 43);
  expect(stat('/one.cjs'), ...canonical('/one.cjs'), read('/one.cjs', 'utf8'));
}
test().finally(() => volume.unmount()).then(() => console.log('done'));
