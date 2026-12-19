'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const original = Date;
const object = { count: 3, calc(x) { return x + this.count; } };
test('function and method calls', t => {
  const f = t.mock.method(object, 'calc', x => x * 2);
  t.assert.strictEqual(object.calc(2), 4);
  f.mock.mockImplementationOnce(x => x + 1);
  t.assert.strictEqual(object.calc(5), 6);
  t.assert.strictEqual(object.calc(5), 10);
  t.assert.called(f);
  t.assert.callCount(f, 3);
  t.assert.nthCalledWith(f, 1, 2);
  t.assert.lastCalledWith(f, 5);
  t.assert.strictEqual(f.mock.calls[1].this, object);
  f.mock.mockThrownValue(new Error('failed'));
  t.assert.throws(() => object.calc(4), /failed/);
  f.mock.mockReturnValue(11);
  t.assert.strictEqual(object.calc(4), 11);
});
test('restoration and property access', t => {
  t.assert.strictEqual(object.calc(4), 7);
  const property = t.mock.property(object, 'count', 8);
  t.assert.strictEqual(object.count, 8);
  object.count = 7;
  t.assert.strictEqual(object.count, 7);
  t.assert.deepStrictEqual(property.mock.accesses.map(x => x.type), ['get', 'set', 'get']);
});
test('virtual clock', t => {
  t.assert.strictEqual(object.count, 3);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval', 'setImmediate'], now: 123 });
  const calls = [];
  const repeat = setInterval(() => calls.push(['repeat', Date.now()]), 3);
  setTimeout(() => calls.push(['timeout', new Date().getTime()]), 5);
  setImmediate(() => calls.push(['immediate', Date.now()]));
  clearTimeout(setTimeout(() => t.assert.fail('cancelled timer fired'), 1));
  t.mock.timers.tick(10);
  clearInterval(repeat);
  t.mock.timers.tick(10);
  t.assert.deepStrictEqual(calls, [
    ['immediate', 133], ['repeat', 133], ['timeout', 133], ['repeat', 133], ['repeat', 133]
  ]);
});
after(() => assert.strictEqual(Date, original));
