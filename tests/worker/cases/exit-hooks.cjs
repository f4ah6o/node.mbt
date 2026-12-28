'use strict';

const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');

const source = `
  const { workerData: { mode, finalCode }, parentPort } = require('node:worker_threads');
  process.exitCode = 95;
  process.on('exit', code => {
    parentPort.postMessage([code, process.exitCode]);
    process.exitCode = finalCode;
  });
  function fail() { throw new Error('failed'); }
  if (mode === 'explicit') process.exit(42);
  if (mode === 'immediate') setImmediate(fail);
  if (mode === 'promise') Promise.reject(new Error('failed'));
  if (mode === 'uncaught') fail();
  if (mode === 'handled') {
    process.on('uncaughtException', () => { process.exitCode = 97; });
    fail();
  }
  if (mode === 'handler') {
    process.on('uncaughtException', () => { throw new Error('secondary'); });
    fail();
  }
  if (mode === 'closing') process.on('exit', fail);
`;

async function run(mode, finalCode) {
  const worker = new Worker(source, { eval: true, workerData: { mode, finalCode } });
  // A worker's user port and error channel are independent. Both must be
  // drained before the final exit notification.
  const messages = [];
  const errors = [];
  worker.on('message', value => messages.push(value));
  worker.on('error', error => errors.push(error.message));
  const status = await new Promise(resolve => worker.once('exit', resolve));
  const initial = { explicit: 42, handled: 97, closing: 95, natural: 95 }[mode] ?? 1;
  assert.deepEqual(messages, mode === 'handler' ? [] : [[initial, initial]]);
  assert.deepEqual(errors, mode === 'handler' ? ['secondary'] :
    ['explicit', 'handled', 'natural'].includes(mode) ? [] : ['failed']);
  assert.equal(status, mode === 'handler' ? 1 : finalCode);
  return status;
}

(async () => {
  for (const mode of ['natural', 'explicit', 'uncaught', 'immediate', 'promise', 'handled', 'handler', 'closing'])
    console.log(mode, await run(mode, 98), await run(mode, 0));
})().catch(error => { console.error(error); process.exitCode = 1; });
