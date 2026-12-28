'use strict';

const assert = require('node:assert/strict');
const { locks } = require('node:worker_threads');

async function run() {
  const callback = lock => [lock.name, lock.mode];
  const reads = [];
  const key = { [Symbol.toPrimitive](hint) { reads.push('name:' + hint); return 'a\0b'; } };
  const options = new Proxy({
    mode: { [Symbol.toPrimitive](hint) { reads.push('mode:' + hint); return 'shared'; } },
  }, { get(target, property) { reads.push(property); return target[property]; } });
  assert.deepEqual(await locks.request(key, options, callback), ['a\0b', 'shared']);
  assert.deepEqual(reads, ['name:string', 'ifAvailable', 'mode', 'mode:string', 'signal', 'steal']);
  console.log(reads.join(','));
  assert.deepEqual(await locks.request('x', callback, undefined), ['x', 'exclusive']);
  assert.deepEqual(await locks.request('x', null, callback), ['x', 'exclusive']);
  assert.deepEqual(await locks.request('x', Object.assign(() => {}, { mode: 'shared' }), callback),
                   ['x', 'exclusive']);
  for (const receiver of [null, undefined, {}, 42]) {
    assert.deepEqual(await locks.request.call(receiver, 'x', callback), ['x', 'exclusive']);
    await assert.rejects(locks.query.call(receiver),
                         error => error instanceof TypeError && error.code === undefined);
  }
  const inherited = Object.create(Object.getPrototypeOf(locks));
  assert.deepEqual(await locks.query.call(inherited), { held: [], pending: [] });
  for (const args of [
    [Symbol(), null], ['x', 'exclusive', callback], ['x', 1, callback],
    ['x', { mode: Symbol() }, callback], ['x', { mode: null }, callback],
    ['x', { signal: null }, callback], ['x', { signal: {} }, callback],
    ['x', { signal: { aborted: false } }, callback],
    ['x', { signal: false }, callback], ['x', { get ifAvailable() { throw new RangeError('read'); } }, callback],
  ]) {
    const promise = locks.request(...args);
    assert.ok(promise instanceof Promise);
    await assert.rejects(promise, error => {
      console.log(error.name, error.code, error.message);
      return error instanceof TypeError || error instanceof RangeError;
    });
  }
  assert.deepEqual(await locks.query(), { held: [], pending: [] });
}
run().catch(error => { console.error(error); process.exitCode = 1; });
