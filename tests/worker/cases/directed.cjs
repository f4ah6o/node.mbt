const wt = require('worker_threads');
if (wt.isMainThread) {
  const worker = new wt.Worker(__filename);
  process.on('workerMessage', (value, source) => {
    console.log('back', value, source === worker.threadId);
    worker.postMessage('close');
  });
  worker.once('message', async () => {
    const { port1, port2 } = new MessageChannel();
    const reply = new Promise(resolve => port1.once('message', resolve));
    await wt.postMessageToThread(worker.threadId, { port: port2 }, [port2]);
    console.log('reply', await reply);
    port1.close();
    worker.postMessage('again');
  });
} else {
  process.on('workerMessage', ({ port }, source) => {
    port.postMessage('source=' + source);
    port.close();
  });
  wt.parentPort.on('message', value => {
    if (value === 'again') wt.postMessageToThread(0, 'from child');
    else wt.parentPort.close();
  });
  wt.parentPort.postMessage('ready');
}
