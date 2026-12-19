const wt = require('worker_threads');
if (wt.isMainThread) {
  const worker = new wt.Worker(__filename);
  worker.on('message', value => console.log('startup', value));
  wt.postMessageToThread(worker.threadId, 7).then(() => worker.postMessage('close'));
} else {
  process.on('workerMessage', value => wt.parentPort.postMessage(value * 2));
  wt.parentPort.once('message', () => wt.parentPort.close());
}
