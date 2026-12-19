const { Worker, parentPort, isMainThread } = require('worker_threads');
if (isMainThread) {
  const map = new Map();
  const key = { id: 7 };
  const data = {
    key, map, set: new Set([key]), date: new Date(123), regexp: /ab/gim,
    sparse: [, 9], count: 2n ** 70n, data: Buffer.from('hi'),
    error: new TypeError('bad', { cause: key }), blob: new Blob(['abc'], { type: 'text/plain' }),
  };
  map.set(key, data);
  data.self = data;
  data.view = new DataView(data.data.buffer, data.data.byteOffset, 2);
  const worker = new Worker(__filename);
  worker.postMessage(data);
  worker.once('message', async copy => {
    console.log(copy === copy.self, copy.map.get(copy.key) === copy, copy.set.has(copy.key));
    console.log(+copy.date, copy.regexp.flags, copy.sparse.length, 0 in copy.sparse, String(copy.count));
    console.log(copy.error instanceof TypeError, copy.error.cause === copy.key, await copy.blob.text());
    console.log(copy.data instanceof Uint8Array, !Buffer.isBuffer(copy.data), copy.data.buffer === copy.view.buffer,
                copy.view.getUint16(0));
  });
} else {
  parentPort.once('message', value => parentPort.postMessage(value));
}
