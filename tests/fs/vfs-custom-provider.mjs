// Flags: --experimental-vfs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { ComposableProvider, MemoryProvider, VirtualProvider, create } from 'node:vfs';

const read = promisify(fs.readFile);
const stat = promisify(fs.stat);
const open = promisify(fs.open);
const calls = [];
const store = new MemoryProvider();
store.writeFileSync('/text', 'abc');
const provider = new Proxy(store, {
  get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    return function (...args) {
      assert.equal(this, provider);
      calls.push([key, ...args]);
      return Reflect.apply(value, target, args);
    };
  },
});
const options = { emitExperimentalWarning: false };
const volume = create(provider, options);
const file = volume.mount() + '/text';
function take(...expected) {
  assert.deepEqual(calls.splice(0), expected);
}
try {
  const opts = { encoding: 'utf8' };
  assert.equal(fs.readFileSync(file, opts), 'abc');
  assert.equal(calls.at(-1)[2], opts);
  take(['existsSync', '/text'], ['readFileSync', '/text', opts]);
  assert.equal(await read(file, 'utf8'), 'abc');
  assert.equal((await fs.promises.readFile(file)).toString(), 'abc');
  take(['readFile', '/text', 'utf8'], ['readFile', '/text', undefined]);

  fs.writeFileSync(file, 'xy', 'utf8');
  await fs.promises.appendFile(file, 'z');
  assert.deepEqual(calls.map(([method, path, data, opts]) =>
    [method, path, data, { ...opts }]), [
    ['writeFileSync', '/text', 'xy', { encoding: 'utf8', mode: 0o666, flag: 'w', flush: false }],
    ['appendFile', '/text', 'z', { encoding: 'utf8', mode: 0o666, flag: 'a' }],
  ]);
  calls.length = 0;
  assert.equal(store.readFileSync('/text', 'utf8'), 'xyz');

  assert.equal(fs.statSync(file).size, 3);
  assert.equal((await stat(file)).size, 3);
  assert.equal((await fs.promises.lstat(file)).size, 3);
  await fs.promises.access(file);
  assert.deepEqual(calls.map(([name, path, value]) =>
    [name, path, typeof value === 'object' ? { ...value } : value]), [
    ['existsSync', '/text', undefined],
    ['statSync', '/text', { bigint: false, throwIfNoEntry: true }],
    ['stat', '/text', {}],
    ['lstat', '/text', { bigint: false }],
    ['access', '/text', fs.constants.F_OK],
  ]);
  calls.length = 0;
  fs.closeSync(await open(file, 'r+'));
  const handle = await fs.promises.open(file);
  await handle.close();
  take(['openSync', '/text', fs.constants.O_RDWR, 0o666], ['openSync', '/text', 'r', undefined]);

  const invalid = { code: 'ERR_INVALID_ARG_TYPE', name: 'TypeError' };
  assert.throws(() => fs.writeFileSync(file, 'bad', { flush: 1 }), invalid);
  assert.throws(() => fs.writeFile(file, 'bad', { signal: 1 }, () => {}), invalid);
  await assert.rejects(fs.promises.appendFile(file, 'bad', { signal: null }), invalid);
  const reason = {};
  const signal = AbortSignal.abort(reason);
  for (const [name, ...args] of [['readFile'], ['writeFile', 'a'], ['appendFile', 'b']]) {
    const seen = [];
    fs[name](file, ...args, { signal }, err => {
      assert.equal(err.cause, reason);
      seen.push(err.name, err.code);
    });
    assert.deepEqual(seen, ['AbortError', 'ABORT_ERR']);
    await assert.rejects(fs.promises[name](file, ...args, { signal }),
      { name: 'AbortError', code: 'ABORT_ERR' });
  }
  take();
  assert.equal(store.readFileSync('/text', 'utf8'), 'xyz');
  assert.throws(() => fs.readFileSync(file, 'buffer'), { code: 'ERR_UNKNOWN_ENCODING' });
  take(['existsSync', '/text'], ['readFileSync', '/text', 'buffer']);
} finally {
  volume.unmount();
}

// Exercise inherited methods on a provider that is not a MemoryProvider.
class Layer extends VirtualProvider {
  statSync(...args) { return store.statSync(...args); }
  async stat(...args) { return store.stat(...args); }
  openSync(...args) { return store.openSync(...args); }
  async open(...args) { return store.open(...args); }
}
for (const layer of [new Layer(), new ComposableProvider([new Layer()])]) {
  const mounted = create(layer, options);
  const path = mounted.mount() + '/text';
  try {
    assert.equal(fs.readFileSync(path, 'utf8'), 'xyz');
    assert.equal(await fs.promises.readFile(path, 'utf8'), 'xyz');
  } finally {
    mounted.unmount();
  }
}
console.log('done');
