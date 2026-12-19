const wt = require('worker_threads');
const topic = 'test\0channel';
const first = new BroadcastChannel(topic);
if (wt.isMainThread) {
  const second = new wt.BroadcastChannel(topic);
  const other = new BroadcastChannel('test');
  first.postMessage('queued');
  console.log(first.name === topic, wt.receiveMessageOnPort(second).message,
              wt.receiveMessageOnPort(other), wt.receiveMessageOnPort(first));
  const shared = new SharedArrayBuffer(4);
  const worker = new wt.Worker(__filename);
  worker.on('message', value => {
    if (value === 'ready') first.postMessage({ shared, data: [1, 2, 3] });
    else {
      console.log(value, Atomics.load(new Int32Array(shared), 0));
      first.close();
      other.close();
      second.close();
      try { first.postMessage('late'); } catch (error) { console.log(error.name, error.code); }
    }
  });
  second.onmessage = ({ data }) => {
    data.data[0] = 99;
    Atomics.add(new Int32Array(data.shared), 0, 2);
    worker.postMessage('received');
  };
} else {
  first.onmessage = ({ data }) => {
    Atomics.add(new Int32Array(data.shared), 0, 3);
    wt.parentPort.once('message', () => {
      wt.parentPort.postMessage(data.data.join(','));
      first.close();
    });
  };
  wt.parentPort.postMessage('ready');
}
