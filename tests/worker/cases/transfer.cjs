const { Worker, MessageChannel, isMainThread, workerData } = require('node:worker_threads');
if (isMainThread) {
  const { port1, port2 } = new MessageChannel();
  const ab = new ArrayBuffer(16);
  const view = new Uint8Array(ab, 4, 6);
  view.set([1, 2, 3, 4, 5, 6]);
  const worker = new Worker(__filename, {
    workerData: { port: port2, view, ab },
    transferList: [ab, port2],
  });
  console.log('moved', ab.byteLength, view.byteLength);
  port1.postMessage(9);
  port1.once('message', ({ result, same, offset }) => {
    console.log('reply', Array.from(result).join(','), same, offset);
    port1.close();
  });
  worker.on('exit', code => { process.exitCode = code; });
} else {
  const { port, view, ab } = workerData;
  port.once('message', x => {
    view[0] = x;
    port.postMessage({ result: view, same: view.buffer === ab, offset: view.byteOffset }, [ab]);
    port.close();
  });
}
