const wt = require('node:worker_threads');
async function attempt(id) {
  try { await wt.postMessageToThread(id, 7); }
  catch (err) { console.log(err.name, err.code); }
}
if (wt.isMainThread) {
  (async () => {
    await attempt(0);
    await attempt(123456);
    const worker = new wt.Worker(__filename);
    worker.on('message', async stage => {
      await attempt(worker.threadId);
      worker.postMessage(stage === 1 ? 'install' : 'close');
    });
  })();
} else {
  wt.parentPort.on('message', value => {
    if (value === 'close') return wt.parentPort.close();
    process.on('workerMessage', () => { throw Error('handler'); });
    wt.parentPort.postMessage(2);
  });
  wt.parentPort.postMessage(1);
}
