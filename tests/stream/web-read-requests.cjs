'use strict';
const assert = require('node:assert/strict');
const { ReadableStream, ReadableStreamDefaultController,
  WritableStream } = require('node:stream/web');

async function wrappedQueue() {
  let controller;
  const source = new ReadableStream({ start(c) { controller = c; } }, { highWaterMark:0 });
  const reader = source.getReader();
  const requests = [];
  // Grow with a non-zero head, then deliver data across the wrap boundary.
  for (let i = 0; i < 13; i++) requests.push(reader.read());
  for (let i = 0; i < 7; i++) controller.enqueue(i);
  for (let i = 13; i < 2049; i++) requests.push(reader.read());
  for (let i = 7; i < 2031; i++) controller.enqueue(i);
  controller.close();
  const results = await Promise.all(requests);
  for (let i = 0; i < results.length; i++) {
    assert.equal(results[i].done, i >= 2031);
    assert.equal(results[i].value, i < 2031 ? i : undefined);
  }
  await reader.closed;
}

async function release() {
  let controller;
  const s = new ReadableStream({ start(c) { controller = c; } });
  const r = s.getReader();
  const events = [];
  const watch = (name, promise) => promise.catch(e => events.push([name, e.code, s.locked]));
  const pending = [watch('closed', r.closed), watch('a', r.read()), watch('b', r.read())];
  r.releaseLock();
  await Promise.all(pending);
  assert.deepEqual(events, ['closed', 'a', 'b'].map(name => [name, 'ERR_INVALID_STATE', false]));
  const next = s.getReader();
  const first = next.read();
  controller.enqueue('new');
  assert.equal((await first).value, 'new');
  controller.close();
}

async function pipe() {
  const source = new ReadableStream({ start(c) { c.enqueue('payload'); c.close(); } });
  const log = [];
  const target = new WritableStream({ write(v) { log.push(v); }, close() { log.push('close'); } });
  const invalid = { code:'ERR_INVALID_ARG_TYPE' };
  await assert.rejects(source.pipeTo(target, { signal:{} }), invalid);
  assert.throws(() => source.pipeThrough({ readable:source, writable:target }, 1), invalid);
  assert.equal(source.locked || target.locked, false);
  source.getReader = target.getWriter = () => assert.fail('looked up a public method');
  await source.pipeTo(target, {
    get preventCancel() { log.push('cancel?'); return false; },
    get preventClose() { log.push('close?'); return false; },
  });
  assert.deepEqual(log, ['cancel?', 'close?', 'payload', 'close']);
  assert.equal(source.locked || target.locked, false);
}

async function directDelivery() {
  let controller;
  const s = new ReadableStream({ type:'bytes', start(c) { controller = c; } });
  const r = s.getReader();
  const data = Uint8Array.of(1, 2);
  const item = r.read();
  const put = ReadableStreamDefaultController.prototype.enqueue;
  put.call(controller, data);
  assert.equal((await item).value, data);
  assert.equal(data.byteLength, 2);
  const closed = assert.rejects(r.closed, TypeError);
  assert.throws(() => put.call(controller, data), TypeError);
  await closed;
  assert.equal(data.byteLength, 2);
}

let complete = false;
process.on('exit', () => assert.ok(complete));
(async () => {
  await wrappedQueue();
  await release();
  await pipe();
  await directDelivery();
  complete = true;
  console.log('read requests ok');
})().catch(error => { console.error(error); process.exitCode = 1; });
