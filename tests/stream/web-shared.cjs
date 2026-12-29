'use strict';

const assert = require('node:assert/strict');
const { isDisturbed } = require('node:stream');
const { inspect } = require('node:util');

async function test(View) {
  let controller;
  const stream = new ReadableStream({ type: 'bytes', start(c) { controller = c; } });
  const reader = stream.getReader({ mode: 'byob' });
  const shared = new View(new SharedArrayBuffer(4));
  await assert.rejects(reader.read(shared), { name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE' });
  assert.equal(isDisturbed(stream), false);
  assert.throws(() => controller.enqueue(shared), err => {
    console.log(err.code, err.message);
    return err instanceof TypeError && err.code === 'ERR_INVALID_ARG_VALUE';
  });
  const result = reader.read(new View(new ArrayBuffer(4)));
  controller.enqueue(Uint8Array.of(1, 2, 3, 4));
  const { value, done } = await result;
  assert.equal(done, false);
  console.log(inspect(value));
  assert.equal(isDisturbed(stream), true);
  controller.close();
  await reader.closed;
}

async function settle(type, method) {
  let controller;
  const reader = new ReadableStream({ type, start(c) { controller = c; } }).getReader();
  const events = [];
  const track = tag => () => events.push(tag);
  const read = reader.read().then(track('read'), track('read error'));
  const closed = reader.closed.then(track('closed'), track('closed error'));
  if (method === 'cancel') await reader.cancel();
  else controller[method]();
  await Promise.all([closed, read]);
  console.log(type, method, events.join(','));
}

(async () => {
  for (const View of [Uint8Array, DataView, Uint32Array]) await test(View);
  for (const type of [undefined, 'bytes']) {
    for (const method of ['cancel', 'close', 'error']) await settle(type, method);
  }
  console.log('done');
})().catch(err => { console.error(err); process.exitCode = 1; });
