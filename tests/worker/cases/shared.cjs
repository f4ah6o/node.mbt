const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
if (isMainThread) {
  const shared = new SharedArrayBuffer(16);
  const counters = new Int32Array(shared);
  const workers = Array.from({ length: 4 }, () => new Worker(__filename, { workerData: shared }));
  let exits = 0;
  for (const worker of workers) {
    worker.on('message', array => {
      if (array instanceof Int32Array) Atomics.add(array, 1, 1);
    });
    worker.on('exit', code => {
      if (code) throw Error('child exit ' + code);
      if (++exits === workers.length) console.log('counts', counters[0], counters[1]);
    });
  }
} else {
  const array = new Int32Array(workerData);
  for (let i = 0; i < 1000; ++i) Atomics.add(array, 0, 1);
  parentPort.postMessage(array);
}
