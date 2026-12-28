'use strict';

const assert = require('node:assert/strict');
const trace = [];
const message = { toString() { trace.push('text'); return 'detail'; } };
const options = Object.create({
  get name() {
    trace.push('name');
    return { toString() { trace.push('convert'); return 'TimeoutError'; } };
  },
  get cause() { trace.push('cause'); return 0; },
});
class Problem extends DOMException {}
const error = new Problem(message, options);
assert.deepEqual(trace, ['name', 'text', 'convert', 'cause']);
assert(error instanceof Problem);
assert(error instanceof Error);
assert(Error.isError(error));
assert.equal(error.name, 'TimeoutError');
assert.equal(error.code, DOMException.TIMEOUT_ERR);
assert.equal(Object.getPrototypeOf(DOMException), Function.prototype);
assert.deepEqual(Object.getOwnPropertyNames(error), ['stack', 'cause']);
assert.deepEqual(Object.getOwnPropertyDescriptor(error, 'cause'), {
  value: 0, writable: true, enumerable: false, configurable: true,
});
assert.equal(new DOMException('text', {}).name, 'undefined');
assert.equal(Object.hasOwn(new DOMException('a', { cause: undefined }), 'cause'), true);
assert.equal(DOMException.DOMSTRING_SIZE_ERR, 2);
assert.equal(DOMException.NO_DATA_ALLOWED_ERR, 6);
assert.equal(DOMException.VALIDATION_ERR, 16);
assert.equal(new DOMException('a', 'ValidationError').code, 0);
assert.throws(() => new DOMException('bad', Symbol()), TypeError);
for (const key of ['name', 'message', 'code']) {
  const desc = Object.getOwnPropertyDescriptor(DOMException.prototype, key);
  assert.equal(desc.enumerable, true);
  assert.throws(() => desc.get.call({}), { code: 'ERR_INVALID_THIS' });
}
const symbols = Object.getOwnPropertySymbols(DOMException.prototype);
const clone = symbols.find(key => key.description === 'messaging_clone_symbol');
const deserialize = symbols.find(key => key.description === 'messaging_deserialize_symbol');
error.stack = 'sample';
Object.defineProperty(error, 'name', { value: 'shadow' });
const packet = error[clone]();
assert.deepEqual(packet.data, { name: 'TimeoutError', message: 'detail', stack: 'sample' });
const result = new DOMException();
result[deserialize](packet.data);
assert.deepEqual([result.name, result.message, result.stack], ['TimeoutError', 'detail', 'sample']);
const copy = structuredClone(error);
assert.equal(copy.constructor, DOMException);
assert.equal(copy.name, result.name);
assert.equal(Object.hasOwn(copy, 'cause'), false);
console.log(copy.name, copy.code, copy.message, copy.stack);
