const { Worker } = require('node:worker_threads');
const { once } = require('node:events');
const assert = require('node:assert/strict');

(async () => {
  assert.equal(typeof gc, 'function');
  assert.throws(() => new Worker('', { eval: true, execArgv: ['--expose-gc'] }),
    { code: 'ERR_WORKER_INVALID_EXEC_ARGV' });
  for (const execArgv of [undefined, []]) {
    const worker = new Worker(`
      const { parentPort } = require('node:worker_threads');
      gc();
      const deadline = setTimeout(() => { throw new Error('GC did not complete'); }, 2000);
      gc({ execution: 'async' }).then(() => {
        clearTimeout(deadline);
        parentPort.postMessage(process.execArgv);
      });
    `, { eval: true, execArgv });
    const exit = once(worker, 'exit');
    assert.deepEqual(await once(worker, 'message'), [execArgv ?? ['--expose-gc']]);
    assert.deepEqual(await exit, [0]);
  }
  console.log('inherited GC');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
