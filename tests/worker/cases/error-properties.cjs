'use strict';

const assert = require('node:assert/strict');
const { inspect, types } = require('node:util');
const { Worker } = require('node:worker_threads');

async function failure(source) {
  const worker = new Worker(source, { eval: true });
  const errors = [];
  worker.on('error', error => errors.push(error));
  const code = await new Promise(resolve => worker.once('exit', resolve));
  assert.equal(code, 1);
  assert.equal(errors.length, 1);
  return errors[0];
}

(async () => {
  const error = await failure(`
    class InvalidItem extends TypeError {}
    InvalidItem.prototype.name = 'InvalidItem';
    const cause = new RangeError('range', { cause: 0 });
    const problem = new InvalidItem('item', { cause });
    problem.code = 'SAMPLE';
    problem.data = new Map([['answer', 42]]);
    problem.alias = problem.data;
    problem.method = () => {};
    Object.defineProperty(problem, 'status', { value: 409 });
    Object.defineProperty(problem, 'missing', { get() { throw new Error('ignore'); } });
    throw problem;
  `);
  assert.equal(error.constructor, TypeError);
  assert.equal(error.name, 'InvalidItem');
  assert.equal(error.code, 'SAMPLE');
  assert.equal(types.isNativeError(error), false);
  assert.equal(Object.prototype.toString.call(error), '[object Error]');
  assert.equal(error.cause.constructor, RangeError);
  assert.equal(error.cause.message, 'range');
  assert.equal(error.cause.cause, 0);
  assert.deepEqual(Object.getOwnPropertyNames(error.cause), ['name', 'message', 'stack', 'cause']);
  assert.equal(error.data, error.alias);
  assert.equal(error.alias.get('answer'), 42);
  assert.equal(Object.hasOwn(error, 'method'), false);
  assert.equal(Object.hasOwn(error, 'missing'), false);
  assert.deepEqual(Object.getOwnPropertyDescriptor(error, 'status'), {
    value: 409, enumerable: false, configurable: false, writable: false,
  });

  const group = await failure("throw new AggregateError([new Error('first'), 0], 'group')");
  assert.equal(group.constructor, AggregateError);
  assert.deepEqual(Object.getOwnPropertyNames(group), ['name', 'message', 'stack', 'errors']);
  assert.equal(group.errors[0].message, 'first');
  assert.equal(Object.hasOwn(group.errors[0], 'name'), false);
  assert.equal(group.errors[1], 0);
  const cycle = await failure("const err = new Error('loop'); err.cause = err; throw err");
  assert.equal(inspect(cycle.cause), '[Circular object]');
  const noStack = await failure(`
    const err = new Error('original', { cause: undefined });
    Object.defineProperty(err, 'stack', { get() { throw new Error('ignored'); } });
    throw err;
  `);
  assert.equal(noStack.message, 'original');
  assert.equal(Object.hasOwn(noStack, 'cause'), true);
  assert.equal(Object.hasOwn(noStack, 'stack'), false);
  console.log(error.name, group.message, inspect(cycle.cause), noStack.message);
})().catch(error => { console.error(error); process.exitCode = 1; });
