const { Worker, parentPort, workerData, isMainThread } = require('worker_threads');
if (isMainThread) {
  const store = new SharedArrayBuffer(8);
  const view = new Int32Array(store);
  console.log(Atomics.wait(view, 0, 1), Atomics.wait(view, 0, 0, 0));
  const worker = new Worker(__filename, { workerData: store });
  let finished = false;
  worker.on('message', message => {
    if (message === 'waiting') {
      setTimeout(function wake() {
        if (!finished && !Atomics.notify(view, 1, 1)) setTimeout(wake, 5);
      }, 80);
    } else {
      finished = true;
      console.log('wait', message.result, message.conversions);
    }
  });
  worker.on('exit', () => { finished = true; });
} else {
  const view = new Int32Array(workerData);
  let conversions = 0;
  const convert = x => ({ valueOf() { conversions++; return x; } });
  parentPort.postMessage('waiting');
  const result = Atomics.wait(view, convert(1), convert(0), convert(3000));
  parentPort.postMessage({ result, conversions });
}
