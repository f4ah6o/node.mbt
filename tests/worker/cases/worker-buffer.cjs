'use strict';
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const assert = require('node:assert/strict');
const rounds = 24;
const sequence = (a, i) => {
  const bytes = Buffer.from(a, 8, a.byteLength - 16);
  for (let n = 0; n < bytes.length; ++n) bytes[n] = (bytes[n] * 3 + n + i) & 255;
  return bytes;
};
if (isMainThread) {
  const source = Buffer.allocUnsafeSlow(2048);
  source.fill(0x53);
  const expected = new Uint8Array(source).buffer;
  const shared = new SharedArrayBuffer(4);
  const worker = new Worker(__filename, {
    workerData: { source, shared, slice: source.subarray(8, -8) }, transferList: [source.buffer],
  });
  assert.equal(source.byteLength, 0);
  let received = 0;
  worker.on('message', ({ seq, bytes, view }) => {
    assert.equal(seq, ++received);
    assert.equal(bytes.buffer, view.buffer);
    assert.equal(bytes.byteOffset, 8);
    assert.equal(bytes.length, 2032);
    assert(!Buffer.isBuffer(bytes));
    assert(view instanceof DataView);
    const reference = sequence(expected, seq);
    assert.equal(Buffer.compare(bytes, reference), 0);
    assert.equal(view.getUint32(0, true), reference.readUInt32LE());
    if (received === rounds) {
      assert.equal(Atomics.load(new Int32Array(shared), 0), rounds);
      assert.deepEqual(new Uint8Array(bytes.buffer), new Uint8Array(expected));
      console.log('roundtrip', received, reference.subarray(-6).toString('hex'));
    } else {
      worker.postMessage(bytes, [bytes.buffer]);
      assert.equal(bytes.byteLength, 0);
    }
  });
  worker.on('exit', code => {
    assert.equal(code, 0);
    assert.equal(received, rounds);
    console.log('exit', code, worker.threadId);
  });
} else {
  const { source, shared, slice } = workerData;
  assert.equal(source.buffer, slice.buffer);
  assert.equal(slice.byteOffset, 8);
  function send(view) {
    const seq = Atomics.add(new Int32Array(shared), 0, 1) + 1;
    const bytes = sequence(view.buffer, seq);
    if (seq !== rounds) parentPort.once('message', send);
    parentPort.postMessage({ seq, bytes, view: new DataView(bytes.buffer, 8, bytes.length) }, [bytes.buffer]);
    assert.equal(view.byteLength, 0);
  }
  send(source);
}
