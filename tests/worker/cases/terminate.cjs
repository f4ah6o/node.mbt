const { Worker } = require('worker_threads');
async function stop(source) {
  const worker = new Worker("require('worker_threads').parentPort.postMessage('ready'); " + source, { eval: true });
  await new Promise(resolve => worker.once('message', resolve));
  console.log('terminate', await worker.terminate(), worker.threadId);
}
stop('for (;;) {}').then(() => stop('Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)'));
