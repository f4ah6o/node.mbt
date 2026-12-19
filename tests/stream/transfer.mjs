import { once } from 'node:events';
import { MessageChannel } from 'node:worker_threads';
const log = (...args) => console.log(JSON.stringify(args));
const transfer = item => structuredClone(item, { transfer:[item] });
const turn = () => new Promise(resolve => setImmediate(resolve));
// Idle stream ports are unreferenced. Keep the harness alive until the
// original sources acknowledge remote close, cancellation and abort.
const watchdog = setTimeout(() => { throw new Error('transfer did not complete'); }, 5000);

for (const Type of [ReadableStream, WritableStream, TransformStream]) {
  const stream = new Type();
  const target = stream.readable ?? stream;
  const lock = target.getReader?.() ?? target.getWriter();
  try { transfer(stream); } catch (err) { log(Type.name, err.name, err.code, err.message); }
  lock.releaseLock();
  try { structuredClone(stream); } catch (err) { log(Type.name, err.name, err.code, err.message); }
  try {
    structuredClone([stream, () => {}], { transfer:[stream] });
  } catch (err) {
    log('rollback', err.name, target.locked, stream.writable?.locked);
  }
}

{
  const [first, second] = ReadableStream.from([new Uint8Array([1, 2]), 'echo']).tee();
  const copy = structuredClone({ second, alias:second }, { transfer:[second] });
  log('tee', copy.second === copy.alias, second.locked, copy.second.locked);
  log(await Array.fromAsync(copy.second), await Array.fromAsync(second), await Array.fromAsync(first));
}

{
  const { port1, port2 } = new MessageChannel();
  const source = new ReadableStream({
    type:'bytes',
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.close();
    },
  });
  const receive = once(port1, 'message');
  port2.postMessage(source, [source]);
  log('first transfer', source.locked);
  const [middle] = await receive;
  const result = once(port2, 'message');
  port1.postMessage(middle, [middle]);
  log('second transfer', middle.locked);
  const [last] = await result;
  log('received', last.locked);
  try { last.getReader({ mode:'byob' }); } catch (err) { log('bytes', err.name, err.code); }
  log('twice', await Array.fromAsync(last));
  port1.close();
  port2.close();
}

{
  const history = [];
  const closed = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const sink = new WritableStream({
    async write(value) { history.push(value); await gate.promise; },
    close() { history.push('closed'); closed.resolve(); },
  });
  const writer = transfer(sink).getWriter();
  log('writable', sink.locked, writer.desiredSize);
  await writer.write('a');
  log('one outstanding', history);
  await writer.write('b');
  log('one consumed', history);
  gate.resolve();
  await writer.close();
  await closed.promise;
  await turn();
  log(history, sink.locked);
}

{
  const source = new TransformStream({
    transform(value, controller) { controller.enqueue(value * 3); },
    flush(controller) { controller.enqueue('end'); },
  });
  const moved = transfer(source);
  log('transform', source.readable.locked, source.writable.locked, moved.readable.locked, moved.writable.locked);
  const writer = moved.writable.getWriter();
  const output = Array.fromAsync(moved.readable);
  await Promise.all([writer.write(2), writer.write(4), writer.close()]);
  log(await output, source.readable.locked, source.writable.locked);
}

{
  const canceled = Promise.withResolvers();
  const source = new ReadableStream({ cancel(reason) { canceled.resolve(reason); } });
  await transfer(source).cancel('canceled');
  log(await canceled.promise);
  const aborted = Promise.withResolvers();
  const sink = new WritableStream({ abort(reason) { aborted.resolve(reason); } });
  await transfer(sink).abort('aborted');
  log(await aborted.promise);
  const broken = transfer(new ReadableStream({ start(c) { c.error(new TypeError('failure')); } }));
  try { await broken.getReader().read(); } catch (err) { log(err.name, err.message); }
}
clearTimeout(watchdog);
console.log('complete');
