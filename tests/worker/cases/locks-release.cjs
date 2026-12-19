// Keep these differences visible. Even a thrown callback or an abruptly
// terminated owner must release its locks and let waiting workers proceed.
const { Worker, locks, parentPort, isMainThread } = require('node:worker_threads');
const { once } = require('node:events');
if (isMainThread) {
  (async () => {
    await locks.request('failed', () => { throw new Error('sync'); }).catch(() => {});
    console.log('held after throw', (await locks.query()).held.length);
    const worker = new Worker(__filename);
    await once(worker, 'message');
    const acquired = locks.request('terminated', () => 'released');
    const code = await worker.terminate();
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('pending'), 500); });
    console.log('after termination', code, await Promise.race([acquired, timeout]));
    clearTimeout(timer);
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  parentPort.on('message', () => {});
  locks.request('terminated', () => {
    parentPort.postMessage('held');
    return new Promise(() => {});
  });
}
