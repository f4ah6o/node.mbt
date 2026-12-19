'use strict';

const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { once } = require('node:events');
if (isMainThread) {
  (async () => {
    const module = new WebAssembly.Module(fs.readFileSync('arithmetic.wasm'));
    const worker = new Worker(__filename, { workerData: [module, module] });
    const [value] = await once(worker, 'message');
    assert.equal(value, 42);
    assert.equal(await worker.terminate(), 1);
    const { spin, add } = new WebAssembly.Instance(module).exports;
    assert.throws(() => vm.runInNewContext('spin()', { spin }, { timeout: 50 }),
      { code: 'ERR_SCRIPT_EXECUTION_TIMEOUT' });
    assert.equal(add(41, 1), 42);
    console.log('worker transfer, termination and VM timeout');
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  assert.equal(workerData[0], workerData[1]);
  const api = new WebAssembly.Instance(workerData[0]).exports;
  parentPort.postMessage(api.add(15, 27));
  api.spin();
}
