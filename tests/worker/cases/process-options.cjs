'use strict';
const { Worker } = require('node:worker_threads');
const assert = require('node:assert/strict');
const buffers = `
  const { parentPort } = require('node:worker_threads');
  const data = [Buffer.allocUnsafe(17), Buffer.allocUnsafe(64, 64), Buffer.allocUnsafeSlow(17, 128)];
  parentPort.postMessage([process.execArgv, data.every(block => block.every(x => x === 0))]);
`;

function run(code, options) {
  return new Promise(resolve => {
    const worker = new Worker(code, { ...options, eval: true });
    const events = [];
    worker.on('message', data => events.push(['message', data]));
    worker.on('error', error => events.push(['error', error.name, error.code, error.message]));
    worker.once('exit', status => resolve([...events, ['exit', status]]));
  });
}

(async () => {
  for (const execArgv of [undefined, []]) {
    const result = await run(buffers, { execArgv });
    assert.deepEqual(result, [['message', [execArgv ?? ['--zero-fill-buffers'], true]], ['exit', 0]]);
    console.log(JSON.stringify(result));
  }
  for (const value of ['--zero-fill-buffers', '--no-zero-fill-buffers',
    '--unhandled-rejections=unknown', '--unhandled-rejections']) {
    for (const options of [{ execArgv: [value] }, { env: { NODE_OPTIONS: value } }]) {
      assert.throws(() => new Worker('', { ...options, eval: true }), error => {
        console.log(JSON.stringify([error.name, error.code, error.message]));
        return error.code === 'ERR_WORKER_INVALID_EXEC_ARGV';
      });
    }
  }
  for (const options of [
    { execArgv: ['--unhandled-rejections', 'strict'] },
    { env: { NODE_OPTIONS: '--unhandled-rejections=none' } },
    { execArgv: ['--unhandled-rejections=none', '--unhandled-rejections=throw'] },
  ]) {
    console.log(JSON.stringify(await run("Promise.reject(new Error('example'))", options)));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
