'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const script = new vm.Script('result = 1');
const box = vm.createContext();
const type = { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' };
const range = { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' };
for (const [key, value, error] of [
  ['filename', false, type], ['columnOffset', 2 ** 31, range],
  ['lineOffset', 0.5, range], ['lineOffset', null, type],
  ['produceCachedData', 7, type], ['cachedData', {}, type],
]) {
  assert.throws(() => new vm.Script('true', { [key]:value }), error);
  assert.throws(() => vm.compileFunction('return 2', [], { [key]:value }), error);
}
for (const [key, value, error] of [
  ['timeout', -1, range], ['timeout', 2 ** 32, range],
  ['timeout', '5', type], ['breakOnSigint', 0, type], ['displayErrors', null, type],
]) assert.throws(() => script.runInContext(box, { [key]:value }), error);
assert.equal('result' in box, false);
const sentinel = new Error('sentinel');
const observations = [];
const config = {
  get timeout() { observations.push('time'); return 50; },
  get displayErrors() { observations.push('display'); throw sentinel; },
  get breakOnSigint() { assert.fail('late getter called'); },
};
assert.throws(() => script.runInContext(box, config), e => e === sentinel);
assert.deepEqual(observations, ['time', 'display']);
assert.equal('result' in box, false);
assert.throws(() => vm.runInNewContext('true', {}, { contextCodeGeneration:{ wasm:1 } }), type);
assert.throws(() => vm.createContext({}, { microtaskMode:'other' }),
              { name:'TypeError', code:'ERR_INVALID_ARG_VALUE' });
assert.throws(() => vm.compileFunction('', [], { contextExtensions:[1] }), type);
assert.throws(() => vm.runInContext('true', {}), type);
assert.equal(script.runInNewContext(box), 1);
console.log(JSON.stringify(observations));
