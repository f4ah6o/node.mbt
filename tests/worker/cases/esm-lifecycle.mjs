import assert from 'node:assert/strict';
import { once } from 'node:events';
import { isMainThread, Worker, parentPort, workerData } from 'node:worker_threads';

if (isMainThread) {
  const url = new URL(import.meta.url);
  assert.throws(() => new Worker(url, { eval: true }), { code: 'ERR_INVALID_ARG_VALUE' });
  let disposed;
  {
    await using task = new Worker(url, { workerData: 'scope' });
    disposed = once(task, 'exit');
    assert.deepEqual(await once(task, 'message'), ['scope']);
  }
  assert.deepEqual(await disposed, [1]);
  const suspended = new Worker(url, { workerData: 'top-level await' });
  assert.deepEqual(await once(suspended, 'message'), ['top-level await']);
  assert.equal(await suspended.terminate(), 1);
  console.log('ESM URL, async disposal, termination during top-level await');
} else {
  await Promise.resolve();
  parentPort.postMessage(workerData);
  if (workerData === 'scope') parentPort.on('message', () => {});
  else await new Promise(resolve => parentPort.once('message', resolve));
}
