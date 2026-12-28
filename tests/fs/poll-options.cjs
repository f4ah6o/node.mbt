'use strict';
const assert = require('node:assert/strict');
const hooks = require('node:async_hooks');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const file = 'poll-options';
const listen = () => {};
for (const path of [Buffer.from(file), new Uint8Array([97])]) {
  for (const operation of [fs.watchFile, fs.unwatchFile]) {
    assert.throws(() => operation(path, listen), {
      code: 'ERR_INVALID_ARG_TYPE', message: /"paths\[0\]"/,
    });
  }
}
for (const interval of [undefined, null, false, '1', 1n, NaN, -1, 1.5, 2 ** 32]) {
  assert.throws(() => fs.watchFile(file, { interval }, listen), {
    code: typeof interval === 'number' ? 'ERR_OUT_OF_RANGE' : 'ERR_INVALID_ARG_TYPE',
    message: /"interval"/,
  });
}
const failure = new Error('reading options');
assert.throws(() => fs.watchFile(file, { get other() { throw failure; } }, null),
  error => error === failure);

const url = pathToFileURL(file);
const options = Object.create({ interval: -1 });
options.persistent = undefined;
const w = fs.watchFile(url, options, listen);
assert.equal(w._handle.hasRef(), false);
assert.equal(w.ref(), w);
assert.equal(w._handle.hasRef(), true);
assert.equal(w.start(), undefined);
const reads = [];
const second = fs.watchFile(file, {
  get interval() { reads.push('interval'); return null; },
  get extra() { reads.push('extra'); },
}, listen);
assert.equal(second, w);
assert.deepEqual(reads, ['interval', 'extra']);
const order = [];
w.on('stop', () => order.push('stop'));
w.stop();
w.stop();
order.push('stopped');
assert.equal(w._handle, null);
assert.equal(fs.watchFile(file, listen), w);
assert.equal(w.listenerCount('change'), 3);
fs.unwatchFile(url);
assert.equal(w.listenerCount('change'), 0);
process.nextTick(() => assert.deepEqual(order, ['stopped', 'stop']));

let id;
let resource;
const hook = hooks.createHook({
  init(asyncId, type, _trigger, owner) {
    if (type === 'STATWATCHER') { id = asyncId; resource = owner; }
  },
}).enable();
const next = fs.watchFile(file, { interval: 10, bigint: true }, (current, previous) => {
  assert.equal(typeof current.size, 'bigint');
  assert.equal(previous.size, 0n);
  assert.equal(hooks.executionAsyncId(), id);
  assert.equal(hooks.executionAsyncResource(), resource);
  fs.unwatchFile(file);
});
assert.notEqual(next, w);
assert.equal(next._handle, resource);
assert.equal(next._handle.getAsyncId(), id);
next.once('stop', () => {
  hook.disable();
  assert.equal(next._handle, null);
  assert.equal(hooks.triggerAsyncId(), id);
  console.log('watchFile options, ownership, stop');
  console.log('done');
});
