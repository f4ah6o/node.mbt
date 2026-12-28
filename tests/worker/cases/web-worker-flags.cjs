'use strict';
const assert = require('node:assert/strict');
const { Worker: Thread, isMainThread, parentPort } = require('node:worker_threads');
const on = '--experimental-web-worker';
const off = '--no-experimental-web-worker';

if (!isMainThread) {
  parentPort.postMessage([typeof Worker, typeof DedicatedWorkerGlobalScope, process.execArgv]);
} else {
  function thread(flags) {
    return new Promise((resolve, reject) => {
      const task = new Thread(__filename, { execArgv: flags });
      let result;
      task.once('message', data => { result = data; });
      task.once('error', reject);
      task.once('exit', code => code === 0 ? resolve(result) : reject(new Error('thread failed')));
    });
  }
  (async () => {
    assert.equal(typeof Worker, 'function');
    assert.equal(typeof DedicatedWorkerGlobalScope, 'undefined');
    for (const flag of [on, off]) assert.ok(process.allowedNodeEnvironmentFlags.has(flag));
    process.execArgv.push(off);
    assert.deepEqual(await thread(), ['function', 'undefined', [on]]);
    assert.deepEqual(await thread([on, off]), ['undefined', 'undefined', [on, off]]);
    assert.deepEqual(await thread([]), ['undefined', 'undefined', []]);
    process.execArgv = [];
    const source = 'postMessage([typeof Worker, typeof DedicatedWorkerGlobalScope, process.execArgv])';
    const child = new Worker('data:text/javascript,' + encodeURIComponent(source));
    try {
      const result = await new Promise((resolve, reject) => {
        child.onmessage = e => resolve(e.data);
        child.onerror = e => reject(e.error);
      });
      assert.deepEqual(result, ['function', 'function', [on]]);
      console.log(JSON.stringify(result));
    } finally {
      child.terminate();
    }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
