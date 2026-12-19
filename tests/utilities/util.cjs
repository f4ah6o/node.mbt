'use strict';
const util = require('node:util');
const types = require('util/types');
const print = (...args) => console.log(JSON.stringify(args));
const cyclic = { a: 1 };
cyclic.ref = cyclic;
const obj = Object.defineProperty({ label: "a'b", nested: [true, null, -0] }, 'throws', {
  enumerable: true,
  get() { throw new Error('getter should not run'); }
});
for (const args of [
  ['%s %d %i %f %j %%', 'str', '4', '17px', '-1.5', { x: 3 }],
  ['%s', { key: [1, 2, 3] }], ['%s %d %i %f', 1n, 2n, 3n, 4n],
  ['%j %O', cyclic, cyclic], ['%o', [1, 2, false]], ['%s', Symbol('ok')],
  ['no formatting', 'plain', { x: 1 }], ['%cfoo %x %s', 'color', 5, null],
  ['%%'], ['%i %% %s %%', 2], ['x', -0], ['%s', -0], ['', 42], [obj]
]) print(util.format(...args));
print(util.formatWithOptions({ numericSeparator: true }, '%d %s %f %i', 12345n, 1234567, 1234.56789, '98765'));
print(util.format('%s', { [Symbol.toPrimitive]: hint => 'hint:' + hint }));
print(util.inspect({ c: 3, a: 2, b: 1 }, { sorted: true }));
print(util.inspect({ [util.inspect.custom]: () => 'custom' }));
const custom = { [util.inspect.custom]: () => 'Thing {\n  x: 1\n}' };
const revoked = Proxy.revocable({}, {});
revoked.revoke();
print(util.inspect(revoked), util.inspect(revoked.proxy, { colors:true }),
  util.inspect(revoked.proxy, { showProxy:true }), util.format('%s', revoked.proxy));
for (const pattern of [/^(?<word>[a-z]+)\s+\k<word>$/iu, /(\d{2,5})(?:x|z)/g, /[\x41-\x5a]/]) {
  const colored = util.inspect(pattern, { colors: true });
  print(colored, util.stripVTControlCharacters(colored));
}
print(util.inspect([custom]), util.inspect({ x: { a: custom } }));
print(util.inspect(new Map([[1, new Set([2, 3])]])));
print(util.inspect([1, , 3]), util.inspect(Object.create(null)));
print(util.stripVTControlCharacters('\x1b[31mtest\x1b[39m'),
  util.styleText(['bold', 'red'], 'text', { validateStream: false }));
print(util.toUSVString('abc\ud800'), util.types === types, types.isUint8Array(Buffer.of(1)),
  types.isDate(new Date()), types.isAsyncFunction(async () => {}),
  types.isTypedArray(new Uint16Array(2)), types.isArrayBufferView(new DataView(new ArrayBuffer(1))));
function Base() {}
Base.prototype.test = () => 'base';
function Child() {}
Child.prototype.get = () => 2;
util.inherits(Child, Base);
const child = new Child();
print(child.test(), child.get(), child instanceof Base, Child.super_ === Base);
async function run() {
  const service = { n: 3, add(x, cb) { cb(null, this.n + x, 999); } };
  const wrapped = util.promisify(service.add);
  print(await wrapped.call(service, 4), util.promisify(wrapped) === wrapped);
  service.add[util.promisify.custom] = async x => x * 2;
  print(await util.promisify(service.add)(5));
  await new Promise(resolve => util.callbackify(async x => x + 1)(6, (err, value) => {
    print(err, value);
    resolve();
  }));
  await new Promise(resolve => util.callbackify(async () => { throw 0; })(err => {
    print(err.code, err.reason);
    resolve();
  }));
}
run().catch(err => { console.error(err); process.exitCode = 1; });

for (const value of [
  Object.create(null), Object.assign(Object.create(null), { a: 1 }),
  {}, [], [,,], new Set(), new Map(), new Uint8Array(), new Uint8Array([1])
]) print(util.inspect(value, { depth: -1 }));

for (const [left, right] of [
  ['ABCABBA', 'CBABAC'], ['abca', 'acba'], ['abab', 'baba'], ['😀', '🙂'],
  [['first', 'last'], ['first', 'new', 'last']], [['1'], ['1']], ['same', 'same']
]) print(util.diff(left, right));

const pending = Promise.withResolvers();
const denied = Promise.reject('denied');
denied.catch(() => {});
class Task extends Promise {}
for (const item of [
  pending.promise, denied, Promise.resolve(1), Promise.resolve([1, 2]),
  Object.assign(Task.resolve({ result: true }), { label: 'done' }), new WeakMap(), new WeakSet()
]) print(util.inspect(item), util.inspect(item, { depth: -1 }), util.inspect(item, { colors: true }));
pending.resolve('ready');
print(util.inspect(pending.promise));
const sparse = new Array(125000000);
sparse[7] = 2;
sparse[124999999] = 4;
for (const maxArrayLength of [0, 1, 2, 3, 4]) {
  print(util.inspect(sparse, { maxArrayLength }));
}
