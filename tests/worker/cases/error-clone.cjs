'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Worker, MessageChannel, isMainThread, parentPort, receiveMessageOnPort } =
  require('node:worker_threads');

function payload() {
  const shared = { sample: 42 };
  const failure = new TypeError('bad input', { cause: shared });
  failure.code = 'CUSTOM';
  failure.extra = () => {};
  const cycle = new SyntaxError('loop');
  cycle.cause = cycle;
  const group = new AggregateError([failure], 'batch', { cause: false });
  const missing = new Error();
  missing.stack = 0;
  const dom = new DOMException('invalid', { name: 'DataError', cause: shared });
  dom.stack = new Map([['detail', shared]]);
  return { failure, alias: failure, shared, cycle, group, missing, dom };
}

function verify({ failure, alias, shared, cycle, group, missing, dom }) {
  assert.equal(failure, alias);
  assert.equal(failure.cause, shared);
  assert.equal(failure.constructor, TypeError);
  assert.deepEqual(Object.keys(failure), []);
  assert.deepEqual(Object.getOwnPropertyNames(failure), ['stack', 'message', 'cause']);
  assert.equal(Object.hasOwn(failure, 'code'), false);
  assert.equal(Object.hasOwn(failure, 'extra'), false);
  assert.equal(typeof Object.getOwnPropertyDescriptor(failure, 'stack').get, 'function');
  assert.deepEqual(Object.getOwnPropertyDescriptor(failure, 'cause'), {
    value: shared, writable: true, enumerable: false, configurable: true,
  });
  assert.equal(cycle.cause, cycle);
  assert.equal(group.constructor, Error);
  assert.equal(group.cause, false);
  assert.equal(Object.hasOwn(group, 'errors'), false);
  assert.equal(Object.hasOwn(missing, 'message'), false);
  assert.equal(missing.stack, undefined);
  assert.equal(dom.constructor, DOMException);
  assert.equal(Object.hasOwn(dom, 'cause'), false);
  assert.equal(dom.stack.get('detail'), shared);
  return [failure.name, failure.message, group.name, dom.name];
}

function order(copy) {
  const log = [];
  const error = new Error('old');
  Object.defineProperties(error, {
    message: { configurable: true, value: { toString() { log.push('message'); return 'before'; } } },
    cause: { configurable: true, value: { get value() { log.push('cause'); return 42; } } },
    name: { get() {
      log.push('name');
      Object.defineProperty(error, 'message', { value: 'after' });
      Object.defineProperty(error, 'cause', { value: null });
      return 'RangeError';
    } },
    stack: { get() { log.push('stack'); return 'provided'; } },
  });
  const x = copy(error);
  assert.deepEqual(log, ['name', 'message', 'stack', 'cause']);
  assert.equal(x.constructor, RangeError);
  assert.equal(x.message, 'before');
  assert.equal(x.cause.value, 42);
  assert.equal(x.stack, 'provided');
  const accessor = new Error();
  accessor.stack = undefined;
  const fail = () => assert.fail('unexpected getter');
  Object.defineProperty(accessor, 'message', { get: fail });
  Object.defineProperty(accessor, 'cause', { get: fail });
  assert.deepEqual(Object.getOwnPropertyNames(copy(accessor)), ['stack']);
}

async function run() {
  const { port1, port2 } = new MessageChannel();
  const transfer = value => {
    port1.postMessage(value);
    return receiveMessageOnPort(port2).message;
  };
  try {
    order(structuredClone);
    order(transfer);
    const expected = verify(structuredClone(payload()));
    assert.deepEqual(verify(transfer(payload())), expected);
    const child = new Worker(__filename);
    const message = once(child, 'message');
    const exit = once(child, 'exit');
    child.postMessage(payload());
    const [[received], [code]] = await Promise.all([message, exit]);
    assert.deepEqual(received, expected);
    assert.equal(code, 0);
    console.log(...received);
  } finally {
    port1.close();
    port2.close();
  }
}
if (isMainThread) run().catch(error => { console.error(error); process.exitCode = 1; });
else parentPort.once('message', data => parentPort.postMessage(verify(data)));
