'use strict';

const assert = require('node:assert/strict');
const { inspect } = require('node:util');
const { Worker } = require('node:worker_threads');

async function failure(source) {
  const worker = new Worker(source, { eval: true });
  const errors = [];
  worker.on('error', value => errors.push(value));
  assert.equal(await new Promise(resolve => worker.once('exit', resolve)), 1);
  assert.equal(errors.length, 1);
  return errors[0];
}

(async () => {
  const value = await failure(`
    let reads = 0;
    const first = { get value() { return ++reads; } };
    const map = new Map([[first, new Set([13])]]);
    const view = new DataView(Uint8Array.from([1, 3, 7]).buffer, 1);
    const data = [first, , map, first, view, /ab/gi];
    data.push(data);
    throw data;
  `);
  assert.equal(value[0].value, 1);
  assert.equal(1 in value, false);
  assert.deepEqual([...value[2].get(value[0])], [13]);
  assert.equal(value[3], value[0]);
  assert.equal(value[4].getUint16(0), 0x0307);
  assert.deepEqual(value[5], /ab/gi);
  assert.equal(value[6], value);

  const problem = await failure(`
    let reads = 0;
    const data = { get count() { return ++reads; } };
    throw Object.assign(new Error('input', { cause: data }), { data, alias: data });
  `);
  assert.equal(problem.cause.count, 1);
  assert.equal(problem.data.count, 2);
  assert.notEqual(problem.cause, problem.data);
  assert.equal(problem.data, problem.alias);

  const custom = await failure(`
    const key = require('node:util').inspect.custom;
    throw new Error('input', { cause: { [key]() { return 'custom text'; } } });
  `);
  assert.equal(Object.getPrototypeOf(custom.cause), null);
  assert.equal(inspect(custom.cause), 'custom text');
  const raw = await failure('throw function operation() {}');
  assert.equal(raw, '[Function: operation]');
  const fallback = await failure('throw { get detail() { throw new Error("unavailable"); } }');
  assert.equal(fallback, '{ detail: [Getter] }');
  console.log(value[0].value, problem.data.count, inspect(custom.cause), raw, fallback);
})().catch(error => { console.error(error); process.exitCode = 1; });
