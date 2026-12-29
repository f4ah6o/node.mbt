'use strict';

const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const { setImmediate: turn } = require('node:timers/promises');
const { WritableStream, ReadableStream } = require('node:stream/web');
const storage = new AsyncLocalStorage();
const run = storage.run.bind(storage);

async function batch(duringStart) {
  const seen = [];
  const stream = run('init', () => new WritableStream({
    async start() { await turn(); },
    async write(chunk) {
      await turn();
      seen.push([chunk, storage.getStore()]);
    },
    close() { seen.push(['end', storage.getStore()]); },
  }));
  const writer = stream.getWriter();
  if (!duringStart) await turn();
  await Promise.all([
    run('first', () => writer.write('a')),
    run('second', () => writer.write('b')),
    run('closer', () => writer.close()),
  ]);
  const context = duringStart ? 'init' : 'first';
  assert.deepEqual(seen, [['a', context], ['b', context], ['end', context]]);
}

async function pipe() {
  let controller;
  const seen = [];
  const source = new ReadableStream({ start(c) { controller = c; } }, { highWaterMark: 0 });
  const dest = new WritableStream({
    write(value) {
      seen.push([value, storage.getStore()]);
      return turn();
    },
    close() { seen.push(['end', storage.getStore()]); },
  });
  const result = run('pipe', () => source.pipeTo(dest));
  await turn();
  run('producer', () => { controller.enqueue('a'); controller.enqueue('b'); controller.close(); });
  await result;
  assert.deepEqual(seen, [['a', 'producer'], ['b', 'pipe'], ['end', 'pipe']]);
}

async function interruptedClose() {
  let rejectClose;
  const writer = new WritableStream({
    close() { return new Promise((_, reject) => { rejectClose = reject; }); },
    abort() { assert.fail('cannot abort the sink during close'); },
  }).getWriter();
  await turn();
  const closed = writer.closed;
  const closing = writer.close();
  const abort = writer.abort(new Error('cancel'));
  assert.equal(abort, writer.abort(new Error('duplicate')));
  const results = Promise.allSettled([closed, closing, abort]);
  rejectClose(new Error('sink'));
  assert.deepEqual((await results).map(item => item.reason.message), ['cancel', 'sink', 'sink']);
}

let complete = false;
process.on('exit', () => assert(complete, 'write queue did not finish'));
(async () => {
  await batch(true);
  await batch(false);
  await pipe();
  await interruptedClose();
  complete = true;
  console.log('stream write contexts checked');
})().catch(error => { console.error(error); process.exitCode = 1; });
