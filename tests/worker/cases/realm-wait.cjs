const { Worker, parentPort, isMainThread } = require('worker_threads');
const vm = require('vm');
const wait = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)';
if (isMainThread) {
  try { vm.runInNewContext(wait, {}, { timeout: 35 }); }
  catch (e) { console.log('timeout', e.name, e.code); }
  console.log('recovered', vm.runInNewContext('40 + 2'));
  const worker = new Worker(__filename);
  worker.on('message', () => {
    setTimeout(async () => console.log('cancelled', await worker.terminate()), 50);
  });
} else {
  parentPort.postMessage('entering');
  vm.runInNewContext(wait);
}
