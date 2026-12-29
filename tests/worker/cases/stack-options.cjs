'use strict';
const assert = require('node:assert/strict');
const { Worker, isMainThread, parentPort } = require('node:worker_threads');
const { getOptionValue } = require('internal/options');

if (isMainThread) {
  async function run(options) {
    try {
      const worker = new Worker(__filename, options);
      return await new Promise((resolve, reject) => {
        let row;
        worker.once('message', state => { row = state; });
        worker.once('error', reject);
        worker.once('exit', code => resolve([code, row]));
      });
    } catch (error) {
      return [error.name, error.code, error.message];
    }
  }
  (async () => {
    const before = Error.stackTraceLimit;
    assert.equal(before, 6);
    Error.stackTraceLimit = 2;
    const log = [
      await run({}), await run({ env: {} }),
      await run({ execArgv: ['--stack-trace-limit=4'] }),
      await run({ execArgv: ['--title=local'] }),
    ];
    for (const value of ['--stack_trace_limit 3', '--stack-trace-limit=-1',
        '--stack-trace-limit=+4', '--stack-trace-limit=2suffix', '--stack-trace-limit=',
        '--stack-trace-limit --trace-exit', '--title=local', '--trace-exit --no-trace-exit']) {
      log.push(await run({ env: { NODE_OPTIONS: value } }));
    }
    assert.equal(getOptionValue('--stack-trace-limit'), before);
    console.log(JSON.stringify(log));
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  parentPort.postMessage([Error.stackTraceLimit, getOptionValue('--stack-trace-limit'),
                          getOptionValue('--trace-exit'), process.execArgv]);
}
