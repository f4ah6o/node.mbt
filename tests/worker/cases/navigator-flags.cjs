'use strict';

const assert = require('node:assert/strict');
const { Worker, isMainThread, parentPort, locks } = require('node:worker_threads');
const on = '--experimental-global-navigator';
const off = '--no-experimental-global-navigator';

function inspect() {
  assert.equal(typeof locks.request, 'function');
  assert.equal('navigator' in globalThis, 'Navigator' in globalThis);
  if ('navigator' in globalThis) assert.equal(navigator.locks, locks);
  return [typeof navigator, process.execArgv];
}

function check(options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, options);
    let row;
    worker.once('message', value => { row = value; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code || !row) reject(new Error('missing worker result'));
      else resolve(row);
    });
  });
}

async function run() {
  // CLI flags follow NODE_OPTIONS. Explicit execArgv replaces inherited
  // switches, while a worker can still have its own NODE_OPTIONS.
  assert.deepEqual(inspect(), ['undefined', [off]]);
  for (const key of [on, off, 'no_experimental_global_navigator'])
    assert.equal(process.allowedNodeEnvironmentFlags.has(key), true);
  assert.deepEqual(await check({}), ['undefined', [off]]);
  assert.deepEqual(await check({ execArgv: [] }), ['object', []]);
  const options = { env: { NODE_OPTIONS: off }, execArgv: [] };
  assert.deepEqual(await check(options), ['undefined', []]);
  options.execArgv = [off, on];
  assert.deepEqual(await check(options), ['object', [off, on]]);
  options.execArgv = [on, '--no_experimental_global_navigator=false'];
  assert.deepEqual(await check(options), ['undefined', options.execArgv]);
  console.log('navigator flags', process.execArgv.join());
}
if (isMainThread) run().catch(error => { console.error(error); process.exitCode = 1; });
else parentPort.postMessage(inspect());
