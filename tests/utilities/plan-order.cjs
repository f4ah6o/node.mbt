'use strict';
const test = require('node:test');
test('the callback resolves before queued assertions finish', (t, done) => {
  t.plan(2);
  process.nextTick(() => {
    t.assert.strictEqual(t.name.includes('callback'), true);
    done();
    queueMicrotask(() => Promise.resolve().then(() => {
      queueMicrotask(() => t.assert.ok(true));
    }));
  });
});
test('synchronous callback schedules an assertion', (t, done) => {
  t.plan(1);
  done();
  queueMicrotask(() => Promise.resolve().then(() => t.assert.ok(true)));
});
