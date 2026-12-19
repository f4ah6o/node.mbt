import { once } from 'node:events';
import { isMainThread, parentPort, workerData, Worker } from 'node:worker_threads';
const log = (...args) => console.log(JSON.stringify(args));
const watchdog = setTimeout(() => { throw new Error('worker stream transfer timed out'); }, 6000);
if (isMainThread) {
  const input = ReadableStream.from(['日本語', new Uint8Array([1, 2, 3]), { count:42 }]);
  const done = Promise.withResolvers();
  const writes = [];
  const output = new WritableStream({
    async write(chunk) {
      await new Promise(resolve => setImmediate(resolve));
      writes.push(chunk);
    },
    close() { done.resolve(); },
  });
  const transform = new TransformStream({
    transform(chunk, controller) { controller.enqueue(chunk * 2); },
    flush(controller) { controller.enqueue('finished'); },
  });
  const worker = new Worker(new URL(import.meta.url), {
    workerData:{ input, output, transform }, transferList:[input, output, transform],
  });
  log(input.locked, output.locked, transform.readable.locked, transform.writable.locked);
  const exited = once(worker, 'exit');
  const [report] = await once(worker, 'message');
  await done.promise;
  log(writes, report);
  log(await exited);
  console.log('complete');
} else {
  const { input, output, transform } = workerData;
  const types = [input instanceof ReadableStream, output instanceof WritableStream,
                 transform instanceof TransformStream];
  const writer = output.getWriter();
  for await (const chunk of input) await writer.write(chunk);
  await writer.close();
  const values = Array.fromAsync(transform.readable);
  const request = transform.writable.getWriter();
  for (let i = 1; i <= 6; ++i) await request.write(i);
  await request.close();
  parentPort.postMessage({ types, values:await values });
}
clearTimeout(watchdog);
