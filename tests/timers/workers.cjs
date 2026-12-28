'use strict';

const { Worker, isMainThread, parentPort } = require('node:worker_threads');
const assert = require('node:assert/strict');
const { once } = require('node:events');

if (isMainThread) {
  (async () => {
    for (const flag of ['--async-context-frame', '--no-async-context-frame']) {
      const worker = new Worker(__filename, { execArgv: ['--expose-internals', flag] });
      const ended = once(worker, 'exit');
      const [message] = await once(worker, 'message');
      assert.equal(message.enabled, flag === '--async-context-frame');
      assert.equal(message.value, 42);
      console.log(flag, message.enabled, message.value, await ended);
    }
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  const frame = require('internal/async_context_frame');
  const { AsyncLocalStorage } = require('node:async_hooks');
  const storage = new AsyncLocalStorage();
  storage.run(42, () => setImmediate(() => {
    parentPort.postMessage({ enabled: frame.enabled, value: storage.getStore() });
  }));
}
