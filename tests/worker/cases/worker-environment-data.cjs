'use strict';

const assert = require('node:assert/strict');
const {
  Worker, getEnvironmentData, setEnvironmentData, isMainThread, parentPort, workerData,
} = require('node:worker_threads');

if (isMainThread) {
  const { assignEnvironmentData, getEnvironmentData: lookup } = require('internal/worker');
  assert.equal(lookup, getEnvironmentData);
  assignEnvironmentData(undefined);
  const value = { value: 1 };
  setEnvironmentData('keep', 2);
  assignEnvironmentData(new Map([['example', value], [3, 'remove']]));
  setEnvironmentData(3, undefined);
  assert.equal(lookup('example'), value);
  assert.equal(lookup('keep'), 2);
  assert.throws(() => assignEnvironmentData(null), TypeError);
  assert.throws(() => assignEnvironmentData({}), TypeError);

  async function check(execArgv, exposed) {
    const child = new Worker(__filename, { execArgv, workerData: value });
    value.value = 4;
    let result;
    await new Promise((resolve, reject) => {
      child.once('message', data => { result = data; });
      child.once('error', reject);
      child.once('exit', code => code ? reject(new Error('worker exit ' + code)) : resolve());
    });
    assert.deepEqual(result, [exposed, 1, true, 2, undefined]);
    assert.equal(value.value, 4);
    value.value = 1;
    console.log(JSON.stringify([execArgv, result]));
  }
  (async () => {
    await check(undefined, true);
    await check([], false);
    await check(['--expose_internals'], true);
    await check(['--expose-internals', '--no-expose-internals'], false);
  })().catch(err => { console.error(err); process.exitCode = 1; });
} else {
  let exposed = false;
  try {
    const internal = require('internal/worker');
    exposed = typeof internal.assignEnvironmentData === 'function';
    assert.equal(internal.ownsProcessState, false);
  } catch (err) {
    assert.equal(err.code, 'MODULE_NOT_FOUND');
  }
  const item = getEnvironmentData('example');
  parentPort.postMessage([exposed, item.value, item === workerData, getEnvironmentData('keep'),
                          getEnvironmentData(3)]);
  item.value = 8;
}
