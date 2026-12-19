const { isMainThread, Worker, postMessageToThread, parentPort } = require('worker_threads');
if (isMainThread) {
  const worker = new Worker(__filename);
  worker.once('message', async () => {
    try { await postMessageToThread(worker.threadId, null, 40); }
    catch (e) { console.log(e.name, e.code); }
    await worker.terminate();
  });
} else {
  process.on('workerMessage', () => {});
  parentPort.postMessage('ready');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
}
