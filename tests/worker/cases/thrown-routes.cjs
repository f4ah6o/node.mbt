'use strict';

const assert = require('node:assert/strict');
const { types } = require('node:util');
const { Worker, MessageChannel, receiveMessageOnPort, isMainThread, parentPort } = require('node:worker_threads');

const fault = new DOMException('detail', { name: 'TypeError', cause: false });
const limit = new QuotaExceededError('capacity', { quota: 12, requested: 34 });
const original = new AggregateError([fault, limit], 'batch', { cause: fault });
original.extra = limit;

function verifyMessage(value) {
  assert.equal(value.constructor, Error);
  assert.equal(value.message, 'batch');
  assert.equal(Object.hasOwn(value, 'errors'), false);
  assert.equal(Object.hasOwn(value, 'extra'), false);
  assert.equal(value.cause.constructor, DOMException);
  assert.equal(value.cause.name, 'TypeError');
  assert.equal(value.cause.message, 'detail');
  assert.equal(Object.hasOwn(value.cause, 'cause'), false);
}

function verifyFailure(error) {
  assert.equal(error.constructor, AggregateError);
  assert.equal(error.message, 'batch');
  assert.equal(types.isNativeError(error), false);
  assert.equal(error.cause.constructor, TypeError);
  assert.equal(error.cause.message, '');
  assert.equal(error.cause.cause, false);
  assert.equal(error.errors[0].constructor, TypeError);
  assert.equal(error.errors[0].cause, false);
  assert.notEqual(error.errors[0], error.cause);
  assert.equal(error.errors[1].constructor, Error);
  assert.equal(error.errors[1].message, '');
  assert.equal(error.extra, error.errors[1]);
  assert.equal(Object.hasOwn(error.extra, 'quota'), false);
}

if (!isMainThread) {
  parentPort.postMessage(original);
  throw original;
}

verifyMessage(structuredClone(original));
const { port1, port2 } = new MessageChannel();
try {
  port1.postMessage(original);
  verifyMessage(receiveMessageOnPort(port2).message);
} finally {
  port1.close();
  port2.close();
}
const worker = new Worker(__filename);
const messages = [], errors = [];
worker.on('message', item => messages.push(item));
worker.on('error', error => errors.push(error));
worker.once('exit', code => {
  assert.equal(code, 1);
  assert.equal(messages.length, 1);
  assert.equal(errors.length, 1);
  verifyMessage(messages[0]);
  verifyFailure(errors[0]);
  console.log(messages[0].constructor.name, errors[0].constructor.name, errors[0].cause.name);
});
