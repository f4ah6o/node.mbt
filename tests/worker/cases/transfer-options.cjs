'use strict';

const assert = require('node:assert/strict');
const { MessageChannel, receiveMessageOnPort } = require('node:worker_threads');
const { port1, port2 } = new MessageChannel();

function check(makeList) {
  const bytes = new ArrayBuffer(4);
  new Uint8Array(bytes)[1] = 42;
  const reads = [];
  const list = makeList(bytes, reads);
  assert.equal(port1.postMessage({ get data() { reads.push('message'); return bytes; } }, list), true);
  assert.equal(bytes.byteLength, 0);
  const { message } = receiveMessageOnPort(port2);
  assert.deepEqual([...new Uint8Array(message.data)], [0, 42, 0, 0]);
  console.log(reads.join(','));
  return reads;
}

// Arrays are snapshotted by index, including when a getter grows the list.
assert.deepEqual(check((bytes, reads) => {
  const list = [bytes];
  Object.defineProperty(list, Symbol.iterator, { get() { assert.fail('read iterator'); } });
  Object.defineProperty(list, 0, { get() { reads.push('0'); list.push(bytes); return bytes; } });
  return list;
}), ['0', 'message']);

assert.deepEqual(check((bytes, reads) => {
  let index = 0;
  const iterator = {
    get next() {
      reads.push('next');
      return function() {
        assert.equal(this, iterator);
        return {
          get done() { reads.push('done'); return ++index > 1; },
          get value() { reads.push('value'); return bytes; },
        };
      };
    },
  };
  const list = {
    get [Symbol.iterator]() {
      reads.push('iterator');
      return function() { assert.equal(this, list); return iterator; };
    },
    get transfer() { assert.fail('read options'); },
  };
  return list;
}), ['iterator', 'next', 'done', 'value', 'done', 'message']);

// An unusable direct iterator allows an options object as fallback.
assert.deepEqual(check((bytes, reads) => ({
  [Symbol.iterator]() { return { next() { reads.push('bad'); return 1; } }; },
  get transfer() { reads.push('options'); return new Set([bytes]); },
})), ['bad', 'options', 'message']);
check(bytes => Object.assign(function() {}, { transfer: [bytes] }));
for (const transfer of [null, '', 'abc', { [Symbol.iterator]() { return { next: () => 1 }; } }]) {
  assert.throws(() => port1.postMessage(1, { transfer }), {
    code: 'ERR_INVALID_ARG_TYPE', message: 'Optional options.transfer argument must be an iterable',
  });
}

const bytes = new ArrayBuffer(7);
function* invalid() {
  yield bytes;
  yield port1;
  throw new URIError('iterator failed');
}
assert.throws(() => port1.postMessage(1, invalid()), { name: 'URIError', message: 'iterator failed' });
for (const entry of [undefined, null, 4, 'x', Symbol('x'), {}, new Uint8Array(1)]) {
  assert.throws(() => port1.postMessage(1, [bytes, entry, port1]), {
    name: 'DataCloneError', code: 25, message: 'Found invalid value in transferList.',
  });
}
assert.throws(() => port1.postMessage(1, [bytes, bytes, port1]), {
  name: 'DataCloneError', code: 25, message: 'Transfer list contains duplicate ArrayBuffer',
});
const detached = new ArrayBuffer(2);
detached.transfer();
assert.throws(() => port1.postMessage(1, [bytes, detached]), {
  name: 'DataCloneError', code: 25, message: 'Cannot transfer object of unsupported type.',
});
assert.equal(bytes.byteLength, 7);
assert.equal(receiveMessageOnPort(port2), undefined);
port1.close();
port2.close();
