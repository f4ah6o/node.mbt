'use strict';

const assert = require('node:assert/strict');
const { MessageChannel } = require('node:worker_threads');
const { port1, port2 } = new MessageChannel();
const trace = [];
const iterator = {
  get next() {
    trace.push('next');
    return function() {
      assert.equal(this, iterator);
      const end = this.sent;
      this.sent = true;
      return {
        get done() { trace.push('done'); return end; },
        get value() { trace.push('value'); return port1; },
      };
    };
  },
};
const members = {
  get [Symbol.iterator]() {
    trace.push('iterator');
    return function() { assert.equal(this, members); return iterator; };
  },
};
const event = new MessageEvent('message', {
  lastEventId: { [Symbol.toPrimitive](hint) { trace.push('last:' + hint); return 'id\ud800'; } },
  origin: { [Symbol.toPrimitive](hint) { trace.push('origin:' + hint); return 'src\ud800'; } },
  ports: members,
  get source() { trace.push('source'); return port2; },
});
assert.equal(event.lastEventId, 'id\ud800');
assert.equal(event.origin, 'src\ufffd');
assert.equal(event.source, port2);
assert.equal(event.ports[0], port1);
assert.ok(Object.isFrozen(event.ports));
assert.deepEqual(trace, ['last:string', 'origin:string', 'iterator', 'next', 'next',
                         'done', 'value', 'next', 'done', 'value', 'source']);
console.log(trace.join(','));

const ports = Object.assign([port1, port2], { *[Symbol.iterator]() { yield port2; } });
const reversed = new MessageEvent('message', { ports });
assert.equal(reversed.ports.length, 1);
assert.equal(reversed.ports[0], port2);
for (const invalid of ['', 'abc', {}, null, { [Symbol.iterator]: () => ({}) }]) {
  assert.throws(() => new MessageEvent('message', { ports: invalid }), error => {
    console.log(error.message);
    return error instanceof TypeError && error.code === undefined;
  });
}

// Invalid input must not be serialized or cause a later dictionary member to run.
const accesses = [];
const invalid = {
  get value() { accesses.push('getter'); },
  toJSON() { accesses.push('toJSON'); },
};
assert.throws(() => new MessageEvent('message', { source: invalid }), {
  name: 'TypeError', message: /eventInitDict\.source .*instance of MessagePort/,
});
assert.throws(() => new MessageEvent('message', {
  ports: [port1, invalid],
  get source() { accesses.push('source'); return port1; },
}), { name: 'TypeError', message: /eventInitDict\.ports\[1\].*instance of MessagePort/ });
assert.deepEqual(accesses, []);
port1.close();
port2.close();
