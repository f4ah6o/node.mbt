'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Worker } = require('node:worker_threads');

async function check() {
  // Only exercise validation and post-exit errors. No profile is collected.
  const worker = new Worker('0', { eval: true });
  assert.deepEqual(await once(worker, 'exit'), [0]);
  const methods = {
    getHeapSnapshot: ['exposeInternals', 'exposeNumericValues'],
    startCpuProfile: ['sampleInterval', 'maxBufferSize'],
    startHeapProfile: ['sampleInterval', 'stackDepth', 'forceGC', 'includeObjectsCollectedByMajorGC',
                       'includeObjectsCollectedByMinorGC'],
  };
  const invalid = { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' };
  const range = { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' };
  const stopped = { code: 'ERR_WORKER_NOT_RUNNING', message: 'Worker instance not running' };
  for (const [name, fields] of Object.entries(methods)) {
    for (const value of [null, 0, [], false, 'invalid']) assert.throws(() => worker[name](value), invalid);
    const reads = [];
    const options = new Proxy({}, { get(_, key) { reads.push(key); } });
    const promise = worker[name](options);
    assert.deepEqual(reads, fields);
    assert(promise instanceof Promise);
    await assert.rejects(promise, stopped);
    for (const key of fields) assert.throws(() => worker[name]({ [key]: null }), invalid);
    console.log(name, fields.join(','));
  }
  assert.throws(() => worker.startCpuProfile({ maxBufferSize: 0 }), range);
  assert.throws(() => worker.startCpuProfile({ sampleInterval: NaN }), range);
  assert.throws(() => worker.startHeapProfile({ sampleInterval: 0.5 }), range);
  assert.throws(() => worker.startHeapProfile({ stackDepth: 2 ** 31 }), range);
  assert.throws(() => worker.cpuUsage({ user: 2 ** 53, system: 0 }), {
    ...range, message: /Received 9_007_199_254_740_992$/,
  });
  await assert.rejects(worker.startCpuProfile({ sampleInterval: 0.5, maxBufferSize: 1 }), stopped);
  await assert.rejects(worker.startHeapProfile({ stackDepth: 0, sampleInterval: 1 }), stopped);
  await assert.rejects(worker.getHeapSnapshot({ exposeNumericValues: true }), stopped);
  await assert.rejects(worker.getHeapStatistics(), stopped);
  const descriptor = Object.getOwnPropertyDescriptor(Worker.prototype, Symbol.asyncDispose);
  assert.equal(descriptor.enumerable, false);
  assert.equal(descriptor.value.name, '[Symbol.asyncDispose]');
  let refs = 0;
  worker.ref = () => { refs++; };
  assert.equal(await worker[Symbol.asyncDispose](), undefined);
  assert.equal(refs, 1);
}

check().catch(err => { console.error(err); process.exitCode = 1; });
