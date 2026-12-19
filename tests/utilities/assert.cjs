'use strict';
const a = require('assert');
const s = require('node:assert/strict');
const u = require('util');
const print = (...args) => console.log(JSON.stringify(args));
function result(callback) {
  try { callback(); return true; }
  catch (e) { return [e.name, e.code, e.operator, e.generatedMessage, e instanceof a.AssertionError]; }
}
const x = { a: 1 }, y = { a: 1 };
x.ref = x; y.ref = y;
for (const [actual, expected] of [
  [0, -0], [NaN, NaN], [1, '1'], [1n, 1], [x, y], [{ nested: x }, { nested: x }],
  [[1, 2, 3], [1, 3]], [[1, , 2], [1, undefined, 2]], [{ x: 1, y: '2' }, { x: 1 }],
  [new Date('invalid'), new Date('invalid')], [/a/g, /a/], [new Set([1, 2]), new Set([2, 1])],
  [new Map([[{ k: 1 }, 'a']]), new Map([[{ k: 1 }, 'a']])],
  [new Uint8Array([1, 2]), Buffer.from([1, 2])], [new Uint8Array([2]), new Uint8Array([3])],
  [{ [Symbol.for('k')]: 1 }, {}], [new TypeError('abc'), new Error('abc')],
  [Object.assign(Object.create(null), { a: 1 }), { a: 1 }]
]) {
  print(...['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual', 'partialDeepStrictEqual']
    .map(key => result(() => a[key](actual, expected))),
    u.isDeepStrictEqual(actual, expected, true));
}
print(a.strict === s, s.strict === s, s.equal === a.strictEqual);
for (const check of [
  () => s.ok(false, 'message'), () => a.strictEqual(1), () => s.equal(1, '1'),
  () => a.throws(() => { throw Object.assign(new TypeError('foo'), { code: 'E_TEST' }); },
    { name: 'TypeError', message: /oo/, code: 'E_TEST' }),
  () => a.throws(() => { throw new RangeError('x'); }, TypeError),
  () => a.throws(() => { throw 'foo'; }, x => x === 'foo'),
  () => s.throws(() => {}), () => s.doesNotThrow(() => {}), () => s.ifError(null),
  () => a.match('abc', /bc$/), () => a.doesNotMatch('xyz', /x/),
  () => new a.Assert({ skipPrototype: true }).deepStrictEqual(Object.create(null), {})
]) print(result(check));
(async () => {
  await s.rejects(Promise.reject(new TypeError('test error')), /test/);
  await s.doesNotReject(async () => 1);
  try { await s.rejects(async () => 2); }
  catch (e) { print(e.name, e.code, e.operator); }
  print('done');
})().catch(err => { console.error(err); process.exitCode = 1; });

for (const config of [undefined, { strict: false }, { strict: true, diff: 'full' }]) {
  const instance = new a.Assert(config);
  print(Object.keys(instance), instance.equal === instance.strictEqual,
    instance.equal === a.equal, instance.AssertionError === a.AssertionError);
  print(result(() => instance.equal(5, '5')));
}
const floatZero = new Float64Array([0]);
print(result(() => a.deepEqual(floatZero, new Float64Array([-0]))),
  result(() => a.deepStrictEqual(floatZero, new Float64Array([-0]))));
const cause = message => new Error('outer', { cause: new Error(message) });
try { a.deepStrictEqual(cause('one'), cause('two')); }
catch (error) { print(error.code, error.message); }
const makeKey = n => require('node:crypto').createSecretKey(Buffer.alloc(8, n));
print(u.types.isKeyObject(makeKey(0)), u.isDeepStrictEqual(makeKey(0), makeKey(0)),
  u.isPartialDeepStrictEqual(makeKey(1), makeKey(2)));

// Integer-indexed contents and user-added enumerable keys have separate
// comparison rules. Preserve ordinary properties and symbol keys.
const symbol = Symbol('index metadata');
class View extends Uint8Array {
  #hidden;
  constructor(values, hidden) { super(values); this.#hidden = hidden; }
  getHidden() { return this.#hidden; }
}
const first = new View([1, 2, 3], 5), second = new View([1, 2, 3], 6);
Object.defineProperty(first, 'nonEnumerable', { value: 7 });
first.label = 'visible';
second.label = 'visible';
first[symbol] = { count: 1 };
second[symbol] = { count: 1 };
print(u.isDeepStrictEqual(first, second), first.getHidden() !== second.getHidden());
second[symbol].count++;
print(u.isDeepStrictEqual(first, second), result(() => a.deepEqual(first, second)));
first[symbol].count++;
second.label = 'other';
print(u.isDeepStrictEqual(first, second), u.isPartialDeepStrictEqual(first, second));
delete second.label;
print(u.isDeepStrictEqual(first, second), u.isPartialDeepStrictEqual(first, second));
