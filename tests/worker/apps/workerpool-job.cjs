'use strict';
const workerpool = require('workerpool');
const { isMainThread, threadId, workerData } = require('node:worker_threads');
if (isMainThread || workerData.label !== '変換') throw new Error('worker setup failed');

async function transform(input, index) {
  if (!input.byteLength) throw new RangeError('empty payload');
  // Both jobs must have started in different worker threads before either
  // completes. This also exercises a shared store in the startup data.
  const pending = workerData.pending;
  if (index < 2) {
    if (Atomics.add(pending, 0, 1) === 0) {
      if (Atomics.wait(pending, 0, 1, 8000) === 'timed-out') throw new Error('missing second worker');
    } else {
      Atomics.notify(pending, 0, 1);
    }
  }
  workerpool.workerEmit([index, input.byteOffset, input.byteLength]);
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (bytes[i] + index + 1) & 255;
  await new Promise(resolve => setImmediate(resolve));
  return new workerpool.Transfer({ id: threadId, label: workerData.label, bytes }, [bytes.buffer]);
}
workerpool.worker({ transform });
