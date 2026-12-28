'use strict';

const assert = require('node:assert/strict');
const { locks } = require('node:worker_threads');

async function run() {
  // A bare thenable is adopted by separate waiting and release promises.
  // The native lock only stays held for callbacks returning real Promises.
  for (const kind of ['resolve', 'reject', 'throw', 'signal', 'miss']) {
    let gets = 0, calls = 0, release;
    const held = kind === 'miss'
      ? locks.request('test', () => new Promise(resolve => { release = resolve; })) : null;
    const options = kind === 'signal' ? { signal: new AbortController().signal } : { ifAvailable: true };
    const pending = locks.request('test', options, lock => {
      assert.equal(!!lock, kind !== 'miss');
      return {
        get then() {
          ++gets;
          return (resolve, reject) => {
            ++calls;
            if (kind === 'throw') throw new Error('thrown');
            if (kind === 'reject') reject(new Error('rejected'));
            else resolve(calls);
          };
        },
      };
    });
    assert.equal(gets, kind === 'signal' ? 0 : 2);
    assert.equal(calls, 0);
    const concurrent = locks.request('test', { ifAvailable: true }, lock => !!lock);
    if (kind === 'throw' || kind === 'reject') {
      await assert.rejects(pending, { message: kind === 'throw' ? 'thrown' : 'rejected' });
    } else {
      assert.equal(await pending, kind === 'signal' ? 1 : 2);
    }
    assert.equal(await concurrent, kind !== 'signal' && kind !== 'miss');
    if (held) { release(); await held; }
    assert.equal(calls, kind === 'signal' ? 1 : 2);
    console.log(kind, gets, calls);
  }
  assert.deepEqual(await locks.query(), { held: [], pending: [] });
}
run().catch(error => { console.error(error); process.exitCode = 1; });
