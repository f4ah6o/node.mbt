'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Worker, isMainThread, parentPort, workerData,
        MessageChannel, receiveMessageOnPort } = require('node:worker_threads');

function sample() {
  const buffer = new ArrayBuffer(16, { maxByteLength: 32 });
  const length = new Uint32Array(buffer, 4);
  length[1] = 270;
  const fixed = new Uint32Array(buffer, 4, 3);
  const bytes = new DataView(buffer, 2);
  const words = new DataView(buffer, 2, 14);
  return { buffer, length, same: length, fixed, bytes, words };
}
function extend(data, size) {
  const { buffer, length, same, fixed, bytes, words } = data;
  assert.ok(buffer.resizable);
  assert.equal(buffer.maxByteLength, 32);
  assert.equal(length, same);
  for (const view of [length, fixed, bytes, words]) assert.equal(view.buffer, buffer);
  buffer.resize(size);
  assert.equal(length.length, (size - 4) / 4);
  assert.equal(bytes.byteLength, size - 2);
  assert.equal(fixed.length, 3);
  assert.equal(words.byteLength, 14);
  assert.equal(length[1], 270);
  length[length.length - 1] = size;
}
if (isMainThread) {
  (async () => {
    const channel = new MessageChannel();
    const data = sample();
    channel.port1.postMessage(data);
    const copy = receiveMessageOnPort(channel.port2).message;
    channel.port1.close();
    channel.port2.close();
    extend(copy, 20);
    assert.equal(data.buffer.byteLength, 16);
    const worker = new Worker(__filename, { workerData: data, transferList: [data.buffer] });
    const exit = once(worker, 'exit');
    assert.ok(data.buffer.detached);
    const [reply] = await once(worker, 'message');
    assert.equal(reply.length[4], 24);
    extend(reply, 32);
    assert.equal(await exit.then(([code]) => code), 0);
    console.log('tracking', reply.buffer.byteLength, reply.length.length, reply.bytes.byteLength);
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  extend(workerData, 24);
  parentPort.postMessage(workerData, [workerData.buffer]);
  assert.ok(workerData.buffer.detached);
}
