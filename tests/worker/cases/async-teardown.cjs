const { Worker, workerData, parentPort, isMainThread } = require('node:worker_threads');
const assert = require('node:assert/strict');

async function probe() {
  const shared = new SharedArrayBuffer(16);
  const view = new Int32Array(shared);
  const jobs = Array.from(view, (_, index) => {
    const worker = new Worker(__filename, { workerData: { shared, index } });
    return new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.once('message', () => {
        if (index % 2) worker.terminate().catch(reject);
        else Atomics.notify(view, index, 1);
      });
      worker.once('exit', resolve);
    });
  });
  const exits = await Promise.all(jobs);
  assert.deepEqual(exits, [0, 1, 0, 1]);
  const remaining = Array.from(view, (_, index) => Atomics.notify(view, index));
  console.log('exits', exits.join(','), 'pending', remaining.join(','));
}

if (isMainThread) {
  probe().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  const { shared, index } = workerData;
  const view = new Int32Array(shared);
  const timer = setInterval(() => {}, 1000);
  Atomics.waitAsync(view, index, 0).value.then(() => clearInterval(timer));
  Atomics.waitAsync(view, index, 0, 30000);
  Atomics.waitAsync(view, index, 0);
  parentPort.postMessage('registered');
}
