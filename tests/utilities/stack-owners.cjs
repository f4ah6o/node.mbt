'use strict';
const assert = require('node:assert');
const print = (...values) => console.log(JSON.stringify(values));

const original = Error.prepareStackTrace;
Error.prepareStackTrace = (_, frames) => {
  const frame = frames[0];
  return [frame.getFunctionName(), frame.getTypeName(), frame.getMethodName(),
    frame.isConstructor(), frame.isToplevel(), frame.getThis() === undefined,
    frame.getFunction() === undefined, frame.toString().split(' (')[0]];
};
function named() { print(new Error().stack); }
class Base {
  static run() { print(new Error().stack); }
  get value() { return new Error().stack; }
  run() { print(new Error().stack); }
  async later() {
    await Promise.resolve();
    print(new Error().stack);
  }
}
class Child extends Base {}
async function main() {
  try {
    const b = new Child();
    named();
    ({ named }).named();
    ({ redirect: named }).redirect();
    named.call(b);
    (function () { print(new Error().stack); }).call(b);
    b.run();
    Child.run();
    print(b.value);
    new named();
    await b.later();
    const counts = [];
    const proxy = new Proxy({}, {
      get() { counts.push('get'); },
      getOwnPropertyDescriptor() { counts.push('descriptor'); },
      getPrototypeOf() { counts.push('prototype'); },
      ownKeys() { counts.push('keys'); }
    });
    const plain = Object.create(null);
    Object.defineProperty(plain, 'constructor', { get() { counts.push('constructor'); } });
    named.call(proxy);
    named.call(plain);
    print(counts);
    for (const fn of [assert, assert.ok, assert.fail, assert.strict, assert.equal, assert.strictEqual,
      assert.strict.equal, assert.deepEqual, assert.match, new assert.Assert().deepEqual]) {
      try { check(fn); }
      catch (error) { print(error.code, error.stack); }
    }
  } finally {
    Error.prepareStackTrace = original;
  }
}
function check(fn) { fn(false, /x/); }
main().catch(error => { console.error(error); process.exitCode = 1; });
