'use strict';
const util = require('node:util');
const show = value => console.log(JSON.stringify(value));
for (const [id, names] of [
  ['node:util', ['inspect', 'isDeepStrictEqual', 'styleText', 'format', 'deprecate', 'isArray',
    '_extend', 'parseArgs', '_errnoException', '_exceptionWithHostPort', 'getSystemErrorName',
    'getSystemErrorMessage']],
  ['node:querystring'], ['node:url'], ['node:test'], ['node:test/reporters']
]) {
  const mod = require(id);
  for (const key of names ?? Object.keys(mod).sort()) {
    const value = mod[key];
    if (typeof value === 'function') {
      show([id, key, value.name, value.length, Object.hasOwn(value, 'prototype')]);
    }
  }
}
const test = require('node:test');
show([test === test.test, test === test.it, test.suite === test.describe]);
for (const method of [test, test.suite, test.only, util.parseArgs]) {
  try { Reflect.construct(Object, [], method); show('constructible'); }
  catch (error) { show(error.name); }
}
const assignments = [], target = {};
for (const key of ['a', 'b', 'c']) {
  Object.defineProperty(target, key, { set(value) { assignments.push([key, value]); } });
}
for (const source of [null, undefined, 'abc', 42, { a: 1, b: 2, c: 3, [Symbol('extra')]: 4 }]) {
  show([util._extend(target, source) === target, Reflect.ownKeys(target).map(String)]);
}
show(assignments);
show([util.isArray([]), util.isArray({}), util.isArray(null)]);
const boundTarget = function named(a) { return a; };
const bound = boundTarget.bind(null, 1);
const boundAsync = (async function asyncNamed() {}).bind(null);
const boundGenerator = (function* generatorNamed() {}).bind(null);
const boundClass = class ClassNamed {}.bind(null);
const renamedBound = boundTarget.bind(null);
Object.defineProperty(renamedBound, 'name', { value: 'custom' });
show([
  Function.prototype.toString.call(bound), bound.toString(), bound.name,
  Function.prototype.toString.call(boundAsync),
  Function.prototype.toString.call(boundGenerator),
  Function.prototype.toString.call(boundClass),
  Function.prototype.toString.call(renamedBound), renamedBound.name,
]);
