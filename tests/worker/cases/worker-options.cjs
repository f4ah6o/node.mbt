'use strict';

const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const { once } = require('node:events');

async function sample(options, expected) {
  const worker = new Worker(`
    const { parentPort, threadName } = require('node:worker_threads');
    parentPort.postMessage([threadName, process.argv.slice(2), process.env.DUMMY_OPTION]);
  `, options);
  const message = once(worker, 'message');
  const exit = once(worker, 'exit');
  assert.equal(worker.threadName, expected[0]);
  assert.deepEqual(await message, [expected]);
  assert.deepEqual(await exit, [0]);
  assert.equal(worker.threadName, null);
  console.log(JSON.stringify(expected));
}

async function run() {
  const reads = [];
  const options = new Proxy({
    eval: true, argv: ['flag', 42, Symbol('entry')], execArgv: [],
    name: ' \ud800work\t', env: { DUMMY_OPTION: 123 }, transferList: [],
  }, {
    get(target, key) {
      if (typeof key === 'string') reads.push(key);
      return target[key];
    },
  });
  await sample(options, ['\ufffdwork', ['flag', '42', 'Symbol(entry)'], '123']);
  assert.deepEqual(reads, [
    'execArgv', 'execArgv', 'argv', 'argv', 'argv', 'eval', 'env', 'env', 'env',
    'name', 'name', 'name', 'execArgv', 'resourceLimits', 'trackUnmanagedFds',
    'stdin', 'stdout', 'stderr', 'transferList', 'transferList', 'workerData', 'stdin',
  ]);
  await sample({ eval: true, name: '   ', argv: false, execArgv: null, env: {} }, ['', [], undefined]);
  await sample({ eval: true, name: 0, argv: 0, execArgv: '', env: {} }, ['WorkerThread', [], undefined]);
  for (const name of [true, 3, {}, ['name'], Symbol('name')]) {
    assert.throws(() => new Worker('', { eval: true, name }), {
      code: 'ERR_INVALID_ARG_TYPE', message: /"options.name" property must be of type string/,
    });
  }
  assert.throws(() => new Worker('', { eval: true, env: { DUMMY_OPTION: Symbol('value') } }), {
    name: 'TypeError', message: 'Cannot convert a Symbol value to a string',
  });
  assert.throws(() => new Worker(null, { eval: true, argv: 1, execArgv: 2 }), {
    code: 'ERR_INVALID_ARG_TYPE', message: /"options.execArgv"/,
  });
  assert.throws(() => new Worker(null, { eval: true, argv: 1 }), {
    code: 'ERR_INVALID_ARG_TYPE', message: /"options.argv"/,
  });
}
run().catch(error => { console.error(error); process.exitCode = 1; });
