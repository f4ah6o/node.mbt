const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');
const assert = require('node:assert/strict');

if (isMainThread) {
  const shared = new SharedArrayBuffer(24);
  const view = new Int32Array(shared, 4, 2);
  const wide = new BigInt64Array(shared, 16, 1);
  const wait = Atomics.waitAsync;
  const immediate = (...args) => console.log(JSON.stringify(wait(...args)));
  immediate(view, 0, 1);
  immediate(view, 0, 0, -5);
  immediate(wide, 0, -1n);
  immediate(wide, 0, 0n, 0);
  assert.throws(() => wait(new Int32Array(1), 0, 0), TypeError);
  assert.throws(() => wait(view, 2, 0), RangeError);
  assert.throws(() => wait(wide, 0, 1), TypeError);
  const guard = setTimeout(() => { throw new Error('wait did not settle'); }, 3000);
  (async () => {
    const queue = [1, 2, 3].map(i => wait(view, 0, 0).value.then(status => i + status));
    assert.equal(Atomics.notify(new Int32Array(shared), 1, 1), 1);
    console.log('first', await Promise.race(queue));
    assert.equal(Atomics.notify(view, 0), 2);
    console.log('all', (await Promise.all(queue)).join(','));
    const timed = wait(view, 1, 0, 5);
    console.log('timeout', timed.async, await timed.value, Atomics.notify(view, 1));
    const realm = vm.createContext({ wide });
    const pending = vm.runInContext('Atomics.waitAsync(wide, 0, 0n)', realm);
    assert.equal(Atomics.notify(wide, 0), 1);
    console.log('realm', pending.async, await pending.value);
    const worker = new Worker(__filename, { workerData: view });
    worker.on('message', reply => {
      if (reply === 'ready') {
        // The waiter must wake even if the value is unchanged.
        assert.equal(Atomics.notify(view, 0), 1);
      } else {
        console.log('remote', reply);
        worker.postMessage('done');
      }
    });
    worker.on('exit', code => {
      clearTimeout(guard);
      process.exitCode = code;
    });
  })().catch(error => {
    clearTimeout(guard);
    console.error(error);
    process.exitCode = 1;
  });
} else {
  const pending = Atomics.waitAsync(workerData, 0, 0, 2000);
  parentPort.once('message', () => {});
  pending.value.then(value => parentPort.postMessage(value));
  parentPort.postMessage('ready');
}
