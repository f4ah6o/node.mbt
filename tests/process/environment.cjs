'use strict';
const assert = require('node:assert/strict');
const env = process.env;
const warnings = [];
process.on('warning', w => warnings.push([w.name, w.code, w.message]));
env.VALUE = 42;
env.LOGICAL = true;
env.FIRST_INVALID = undefined;
env.SECOND_INVALID = null;
env['__proto__'] = 'ordinary string';
const data = structuredClone([env, env]);
const [copy] = data;
assert.equal(data[0], data[1]);
assert.equal(Object.getPrototypeOf(copy), Object.prototype);
assert.equal(env.__proto__, 'ordinary string');
assert.equal(Object.hasOwn(copy, '__proto__'), false);
assert.equal(require('node:util').types.isProxy(env), false);
assert.notStrictEqual(Object.getPrototypeOf(env), Object.prototype);
assert.equal(copy.VALUE, '42');
assert.equal(copy.LOGICAL, 'true');
assert.equal(copy.FIRST_INVALID, 'undefined');
assert.equal(copy.SECOND_INVALID, 'null');
env.VALUE = 'new';
assert.equal(copy.VALUE, '42');
assert.throws(() => structuredClone(new Proxy(env, {})), { name: 'DataCloneError' });
try {
  process.env = new Proxy({}, {});
  assert.throws(() => structuredClone(process.env), { name: 'DataCloneError' });
  assert.equal(structuredClone(env).VALUE, 'new');
} finally {
  process.env = env;
}
setImmediate(() => {
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][1], 'DEP0104');
  console.log(JSON.stringify(warnings));
});
