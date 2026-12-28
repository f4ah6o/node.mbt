'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, getEventListeners, on } = require('node:events');
const { MessageChannel } = require('node:worker_threads');

async function run() {
  const target = new EventEmitter();
  const proto = Object.getPrototypeOf(Object.getPrototypeOf((async function* () {}).prototype));
  const mark = Symbol.for('nodejs.watermarkData');
  const trace = [];
  let stream;
  for (const method of ['pause', 'resume']) target[method] = () => {
    const { size, isPaused } = stream[mark];
    trace.push([method, size, isPaused]);
  };
  for (const close of [false, true]) {
    stream = on(target, 'data', { highWatermark: 1, lowWaterMark: 2, close: ['end'] });
    assert.equal(Object.getPrototypeOf(stream), proto);
    assert.equal(Object.hasOwn(stream, Symbol.asyncDispose), false);
    assert.equal(stream[Symbol.asyncIterator](), stream);
    target.emit('data', 1, 2);
    target.emit('data', 3);
    assert.equal(stream[mark].isPaused, true);
    if (close) target.emit('end');
    assert.equal(stream[mark].isPaused, !close);
    assert.deepEqual(await stream.next(), { value: [1, 2], done: false });
    assert.deepEqual(await stream.next(), { value: [3], done: false });
    await stream[Symbol.asyncDispose]();
    const done = await stream.next();
    assert.deepEqual(done, { value: undefined, done: true });
    assert.notEqual(done, await stream.next());
  }
  assert.deepEqual(trace, [['pause', 2, true], ['resume', 1, true], ['pause', 2, true]]);

  for (const value of [false, 0, null, undefined, '']) {
    const iter = on(target, 'data');
    const pending = iter.next().then(() => assert.fail('expected rejection'), reason => reason);
    const trailing = iter.next();
    target.emit('error', value);
    assert.equal(await pending, value);
    assert.equal((await trailing).done, true);
  }
  const delayed = new Error('after return');
  stream.throw(delayed);
  await assert.rejects(stream.next(), err => err === delayed);
  assert.throws(() => on(target, 'data', {
    highWaterMark: 0, get lowWaterMark() { assert.fail('read after invalid highWaterMark'); },
  }), { code: 'ERR_OUT_OF_RANGE' });

  const { signal } = new AbortController();
  const removed = [];
  target.on('removeListener', name => {
    removed.push([name, getEventListeners(signal, 'abort').length]);
  });
  const iter = on(target, 'data', { signal, close: ['end', 'cancel'] });
  const [a, b, c] = await Promise.all([iter.next(), iter.next(), iter.return()]);
  assert.equal(a, b);
  assert.equal(a, c);
  assert.deepEqual(removed, [['cancel', 0], ['end', 0], ['error', 0], ['data', 0]]);

  const { port1, port2 } = new MessageChannel();
  try {
    const messages = on(port1, 'message', { close: ['close'] });
    port2.postMessage('payload');
    assert.deepEqual(await messages.next(), { value: ['payload'], done: false });
    port2.close();
    assert.deepEqual(await messages.next(), { value: undefined, done: true });
    assert.equal(port1.listenerCount('message'), 0);
  } finally {
    port1.close();
    port2.close();
  }
  console.log('iterator', trace.length, removed.length);
}
run().catch(error => { console.error(error); process.exitCode = 1; });
