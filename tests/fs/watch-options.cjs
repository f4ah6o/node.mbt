'use strict';
const assert = require('node:assert/strict');
const hooks = require('node:async_hooks');
const { getEventListeners, once } = require('node:events');
const fs = require('node:fs');

async function main() {
  fs.mkdirSync('root');
  const aborted = new AbortController();
  aborted.abort('cancel');
  const signal = aborted.signal;
  for (const [file, opts, code, message] of [
    ['root', { ignore: [42] }, 'ERR_INVALID_ARG_TYPE', /options.ignore\[0\]/],
    ['root', { encoding: 'bad', ignore: '' }, 'ERR_INVALID_ARG_VALUE', /options.ignore/],
    ['root', { encoding: 'bad', signal: null }, 'ERR_INVALID_ARG_TYPE', /options.signal/],
    [null, { recursive: null }, 'ERR_INVALID_ARG_TYPE', /"path"/],
    ['root', { recursive: true, persistent: 0 }, 'ERR_INVALID_ARG_TYPE', /options.persistent/],
    ['root', { recursive: true, encoding: 0 }, 'ERR_INVALID_ARG_VALUE', /options.encoding/],
    ['missing', { recursive: true }, 'ENOENT', /stat/],
    ['missing', { recursive: true, throwIfNoEntry: false }, 'ABORT_ERR', /aborted/],
    ['missing', {}, 'ABORT_ERR', /aborted/],
  ]) {
    await assert.rejects(fs.promises.watch(file, { signal, ...opts }).next(), { code, message });
  }
  for (const file of [Buffer.from('absent'), new Uint8Array([120])]) {
    const missing = err => err.code === 'ENOENT' && err.filename === file && err.path === String(file);
    assert.throws(() => fs.watch(file), missing);
    await assert.rejects(fs.promises.watch(file).next(), missing);
  }
  assert.throws(() => fs.watch('missing', {}, true), { code: 'ENOENT' });
  fs.watch('root', {}, null).close();
  const ctrl = new AbortController();
  const recursive = fs.watch('root', { signal: ctrl.signal, recursive: true });
  const iter = recursive[Symbol.asyncIterator]();
  const pending = iter.next();
  assert.equal(getEventListeners(ctrl.signal, 'abort').length, 2);
  recursive.emit('change', 'rename', 'child');
  const event = await pending;
  assert.equal(Object.getPrototypeOf(event), null);
  assert.deepEqual(event.value, { eventType: 'rename', filename: 'child' });
  assert.equal(getEventListeners(ctrl.signal, 'abort').length, 1);
  assert.equal((await iter.return()).done, true);
  assert.equal((await iter.next()).done, true);
  assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0);

  let id, resource;
  const hook = hooks.createHook({
    init(asyncId, type, _trigger, owner) {
      if (type === 'FSEVENTWRAP') { id = asyncId; resource = owner; }
    },
  }).enable();
  for (const encoding of ['buffer', 'latin1', 'hex']) {
    const dir = 'watch-' + encoding;
    fs.mkdirSync(dir);
    let observed;
    const watcher = fs.watch(dir, {
      persistent: 'true', encoding,
      ignore(name) { observed = name; return false; },
    });
    try {
      assert.equal(watcher._handle, resource);
      assert.equal(resource.getAsyncId(), id);
      assert.equal(resource.owner, watcher);
      assert.equal(resource.hasRef(), false);
      assert.equal(watcher.ref(), watcher);
      assert.equal(resource.hasRef(), true);
      const change = once(watcher, 'change');
      fs.mkdirSync(dir + '/café');
      const [type, filename] = await change;
      assert.equal(type, 'rename');
      const bytes = Buffer.from('café');
      const expected = encoding === 'buffer' ? bytes : bytes.toString(encoding);
      assert.deepEqual(observed, expected);
      assert.deepEqual(filename, expected);
    } finally {
      watcher.close();
    }
    assert.equal(watcher._handle, null);
  }
  hook.disable();
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
