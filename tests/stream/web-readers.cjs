'use strict';

const assert = require('node:assert/strict');
const { setImmediate: turn } = require('node:timers/promises');
const {
  ReadableStream, ReadableStreamBYOBReader, ReadableStreamDefaultReader,
} = require('node:stream/web');

async function handoff() {
  let controller;
  const stream = new ReadableStream({
    type: 'bytes',
    start(c) { controller = c; },
  });
  class Reader extends ReadableStreamBYOBReader {}
  const reader = new Reader(stream);
  assert(!(reader instanceof ReadableStreamDefaultReader));
  await assert.rejects(ReadableStreamDefaultReader.prototype.read.call(reader),
    { code: 'ERR_INVALID_THIS' });

  const data = new ArrayBuffer(12);
  const view = new Uint16Array(data, 2, 4);
  await assert.rejects(reader.read(view, { min: 5 }), { code: 'ERR_OUT_OF_RANGE' });
  assert.equal(data.byteLength, 12);
  const pending = reader.read(view, { min: 2 });
  assert.equal(data.byteLength, 0);
  const first = controller.byobRequest;
  const head = first.view;
  assert.equal(head, first.view);
  head[0] = 19;
  first.respond(1);
  assert.equal(first.view, null);
  assert.equal(head.byteLength, 0);
  assert.throws(() => first.respond(1), { code: 'ERR_INVALID_STATE' });

  const rest = controller.byobRequest;
  assert.equal(rest.view.byteOffset, 3);
  reader.releaseLock();
  await assert.rejects(pending, { code: 'ERR_INVALID_STATE', message: /Releasing reader/ });
  await assert.rejects(reader.closed, { code: 'ERR_INVALID_STATE', message: /Reader released/ });
  const next = stream.getReader();
  let delivered = false;
  const ready = next.read().then(item => { delivered = true; return item; });
  assert.equal(controller.byobRequest, rest);
  rest.view.set([23, 42]);
  rest.respondWithNewView(rest.view.subarray(0, 2));
  await turn();
  assert.equal(delivered, false);
  controller.enqueue(Uint8Array.of(59));
  assert.deepEqual([...(await ready).value], [19, 23, 42]);
  assert.deepEqual([...(await next.read()).value], [59]);
  controller.close();
  assert.equal((await next.read()).done, true);
  next.releaseLock();
}

async function iterate() {
  let controller, settle, optionsRead = 0;
  const events = [];
  const stream = new ReadableStream({
    start(c) { controller = c; },
    cancel(reason) {
      events.push([reason, stream.locked]);
      return new Promise(resolve => { settle = resolve; });
    },
  });
  const it = stream.values({ get preventCancel() { optionsRead++; return false; } });
  assert.equal(optionsRead, 1);
  assert.equal(it[Symbol.asyncIterator](), it);
  assert.deepEqual(Reflect.ownKeys(it), []);
  assert.equal(String(it), '[object ReadableStream AsyncIterator]');
  await assert.rejects(it.next.call({}), { code: 'ERR_INVALID_THIS' });
  const a = it.next(), b = it.next(), stop = it.return(11), after = it.next();
  controller.enqueue('x');
  controller.enqueue('y');
  assert.deepEqual(await a, { value: 'x', done: false });
  assert.deepEqual(await b, { value: 'y', done: false });
  await turn();
  assert.deepEqual(events, [[11, true]]);
  assert.equal(stream.locked, false);
  settle();
  assert.deepEqual(await stop, { value: 11, done: true });
  assert.deepEqual(await after, { value: undefined, done: true });
}

async function idleBranch() {
  let controller;
  const stream = new ReadableStream({ type: 'bytes', start(c) { controller = c; } });
  const [left, right] = stream.tee();
  const canceled = left.cancel('unused');
  await turn();
  const failure = new Error('source stopped');
  controller.error(failure);
  await canceled;
  await assert.rejects(right.getReader().read(), err => err === failure);
}

async function autoClose() {
  const stream = new ReadableStream({
    type: 'bytes',
    autoAllocateChunkSize: 16,
    pull(controller) {
      const request = controller.byobRequest;
      controller.close();
      request.respond(0);
      assert.equal(request.view, null);
    },
  });
  assert.deepEqual(await stream.values().next(), { done: true, value: undefined });
  assert.equal(stream.locked, false);
}

let complete = false;
process.on('exit', () => assert(complete, 'a reader operation did not settle'));
(async () => {
  await handoff();
  await iterate();
  await idleBranch();
  await autoClose();
  complete = true;
  console.log('web reader checks complete');
})().catch(error => { console.error(error); process.exitCode = 1; });
