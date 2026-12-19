const assert = require('node:assert/strict');
const { open, readFile } = require('node:fs/promises');
const { once } = require('node:events');
const { transferableAbortController } = require('node:util');
const { isMainThread, parentPort, workerData, Worker, MessageChannel,
  receiveMessageOnPort } = require('node:worker_threads');

async function main() {
  const handle = await open('transfer.txt', 'w+');
  const fd = handle.fd;
  await handle.write('parent ');
  const signal = transferableAbortController().signal;
  const bytes = new ArrayBuffer(2);
  const { port1, port2 } = new MessageChannel();
  // A serialization failure must leave every earlier transfer usable.
  assert.throws(() => port1.postMessage({ handle, signal, func() {} },
    [handle, signal, bytes]), { name: 'DataCloneError' });
  assert.equal(handle.fd, fd);
  assert.equal(bytes.byteLength, 2);
  assert.equal(signal.aborted, false);
  assert.throws(() => structuredClone(handle), { name: 'DataCloneError' });
  assert.throws(() => structuredClone(handle, { transfer: [handle, handle] }),
    { name: 'DataCloneError', message: 'Transfer list contains duplicate FileHandle' });

  const pair = structuredClone([handle, handle], { transfer: [handle] });
  assert.equal(handle.fd, -1);
  assert.equal(pair[0], pair[1]);
  assert.equal(pair[0].fd, fd);
  port1.postMessage(pair, [pair[0]]);
  const { message } = receiveMessageOnPort(port2);
  assert.equal(pair[0].fd, -1);
  assert.equal(message[0], message[1]);
  assert.equal(message[0].fd, fd);
  port1.close();
  port2.close();

  const controller = transferableAbortController();
  const worker = new Worker(__filename, {
    workerData: { handle: message[0], signal: controller.signal, bytes },
    transferList: [message[0], controller.signal, bytes],
  });
  assert.equal(message[0].fd, -1);
  assert.equal(bytes.byteLength, 0);
  const exited = once(worker, 'exit');
  const [ready] = await once(worker, 'message');
  assert.deepEqual(ready, { fd, length: 2 });
  const returned = once(worker, 'message');
  controller.abort('stop');
  const [result] = await returned;
  assert.deepEqual(await exited, [0]);
  // This handle must outlive the worker that sent it.
  assert.equal(result.handle.fd, fd);
  assert.equal(result.reason, 'stop');
  await result.handle.write('done');
  await result.handle.close();
  assert.equal(await readFile('transfer.txt', 'utf8'), 'parent worker done');
  console.log('FileHandle round trip with a shared file position and abort');
}

async function child() {
  const { handle, signal, bytes } = workerData;
  const aborted = once(signal, 'abort');
  parentPort.postMessage({ fd: handle.fd, length: bytes.byteLength });
  // An AbortSignal alone does not keep the event loop active.
  const deadline = setTimeout(() => { throw new Error('missing abort'); }, 3000);
  await aborted;
  clearTimeout(deadline);
  await handle.write('worker ');
  parentPort.postMessage({ handle, reason: signal.reason }, [handle]);
  assert.equal(handle.fd, -1);
}

(isMainThread ? main() : child()).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
