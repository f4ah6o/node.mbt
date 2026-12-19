const { Worker, isMainThread, workerData, parentPort, threadId } = require('worker_threads');
if (workerData === 2) {
  parentPort.postMessage([threadId > 0]);
} else {
  const child = new Worker(__filename, { workerData: isMainThread ? 1 : 2 });
  child.on('message', list => {
    if (isMainThread) console.log('nested', list.join(','));
    else parentPort.postMessage([...list, child.threadId !== threadId]);
  });
}
