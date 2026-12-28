'use strict';
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

if (isMainThread) {
  const assert = require('node:assert/strict');
  async function run(mode, stdin) {
    const worker = new Worker(__filename, {
      workerData: mode, stdin, stdout: true, stderr: true,
    });
    const out = [], err = [], messages = [], failures = [];
    worker.stdout.on('data', chunk => out.push(chunk));
    worker.stderr.on('data', chunk => err.push(chunk));
    worker.on('message', value => messages.push(value));
    worker.on('error', error => failures.push([error.name, error.message]));
    const code = await new Promise(resolve => worker.once('exit', resolve));
    assert.equal(code, mode === 'throw' ? 1 : mode === 'force' ? 7 : 0);
    assert.deepEqual(failures, mode === 'throw' ? [['TypeError', 'worker stopped']] : []);
    assert.deepEqual(messages, [[stdin ? 0 : 1, 1]]);
    assert.equal(Buffer.concat(out).toString(), 'ABC');
    assert.equal(Buffer.concat(err).toString(), 'DE');
    console.log(mode, code, JSON.stringify(messages), JSON.stringify(failures));
  }
  (async () => {
    await run('force', true);
    await run('throw', false);
    await run('on-exit', true);
    await run('closed', false);
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  const count = process.listenerCount('exit');
  const out = process.stdout;
  const err = process.stderr;
  parentPort.postMessage([count, process.listenerCount('exit')]);
  function write() {
    out.write('A');
    out.write('B');
    out.write('C');
    err.write('D');
    err.write('E');
  }
  if (workerData === 'on-exit') process.once('exit', write);
  else {
    if (workerData === 'closed') parentPort.close();
    write();
    if (workerData === 'force') process.exit(7);
    if (workerData === 'throw') throw new TypeError('worker stopped');
  }
}
