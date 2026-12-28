'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { writeFileSync } = require('node:fs');
const { Worker } = require('node:worker_threads');

const code = `
  const { parentPort } = require('node:worker_threads');
  parentPort.postMessage([process.execArgv, process.env.WORKER_FILE,
    process.env.NODE_OPTIONS, process.traceProcessWarnings, process.listenerCount('warning')]);
`;
writeFileSync('worker.env', 'WORKER_FILE=read\nNODE_OPTIONS=--no-warnings\n');
(async () => {
  for (const execArgv of [['--env-file=worker.env'], ['--env-file', 'worker.env', '--trace-warnings'],
                         ['--env-file-if-exists=missing'], ['--env-file=missing']]) {
    const worker = new Worker(code, { eval: true, execArgv });
    const [state] = await once(worker, 'message');
    assert.deepEqual(state[0], execArgv);
    assert.equal(state[1], undefined);
    console.log(JSON.stringify(state));
  }
  for (const execArgv of [['--env-file'], ['--env-file='], ['--env-file', '--trace-warnings']]) {
    assert.throws(() => new Worker(code, { eval: true, execArgv }), error => {
      console.log(error.name, error.code, error.message);
      return error.code === 'ERR_WORKER_INVALID_EXEC_ARGV';
    });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
