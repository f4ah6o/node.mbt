import { Worker, parentPort, workerData, isMainThread } from 'node:worker_threads';
if (isMainThread) {
  const worker = new Worker(new URL(import.meta.url), { workerData: 40 });
  worker.on('message', answer => console.log('esm', answer));
  worker.on('exit', code => console.log('exit', code));
} else {
  const value = await Promise.resolve(workerData + 2);
  parentPort.postMessage(value);
}
