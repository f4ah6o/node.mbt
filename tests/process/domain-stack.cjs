'use strict';
const domain = require('node:domain');
const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const a = domain.create();
const b = domain.create();
const names = new Map([[null, 'null'], [undefined, 'empty'], [a, 'a'], [b, 'b']]);
function report(label, id) {
  assert.strictEqual(domain.active, process.domain);
  console.log(label, id, names.get(process.domain), domain._stack.map(x => names.get(x)).join('/'));
}
for (const owner of [a, b]) {
  owner.on('error', e => {
    report('error', e.message);
    process.nextTick(() => report('tick', e.message));
    queueMicrotask(() => report('job', e.message));
    setImmediate(() => report('immediate', e.message));
  });
}
function emit(id) {
  const emitter = new EventEmitter();
  report('before', id);
  emitter.emit('error', new Error(id));
  report('after', id);
}
a.run(() => emit('first'));
assert.equal(process.domain, undefined);
a.run(() => emit('again'));
a.run(() => a.run(() => emit('same')));
a.run(() => b.run(() => b.run(() => emit('child'))));
report('returned', 'root');
