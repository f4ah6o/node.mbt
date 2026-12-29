'use strict';

// Run with --expose-internals --no-warnings.
const assert = require('node:assert/strict');
const { MessageChannel } = require('node:worker_threads');
const { kClone, kTransferList, kTransfer, markTransferMode } =
  require('internal/worker/js_transferable');

async function roundTrip() {
  const pipeline = new TransformStream({
    transform(value, controller) { controller.enqueue(value + 3); },
  });
  const record = [];
  const item = {
    [kTransferList]() {
      record.push('list');
      return [pipeline.readable, pipeline.writable];
    },
    [kTransfer]() {
      record.push('transfer');
      return {
        data:{ readable:pipeline.readable, writable:pipeline.writable },
        deserializeInfo:'internal/webstreams/transformstream:TransferredTransformStream',
      };
    },
  };
  markTransferMode(item, false, true);
  const { port1, port2 } = new MessageChannel();
  try {
    const result = new Promise((resolve, reject) => {
      port1.once('message', resolve);
      port1.once('messageerror', reject);
    });
    port2.postMessage({ get first() { record.push('get'); return item; }, second:item }, [item]);
    assert.deepEqual(record, ['list', 'get', 'transfer']);
    const { first, second } = await result;
    assert.equal(first, second);
    assert(first instanceof TransformStream);
    assert(pipeline.readable.locked && pipeline.writable.locked);
    const writer = first.writable.getWriter();
    const reader = first.readable.getReader();
    const [chunk] = await Promise.all([reader.read(), writer.write(8)]);
    assert.equal(chunk.value, 11);
    await writer.close();
    assert((await reader.read()).done);
    console.log(record.join(','), chunk.value);
  } finally {
    port1.close();
    port2.close();
  }
}

async function decodeError() {
  const failures = [];
  const aborted = Promise.withResolvers();
  const source = new WritableStream({ abort(reason) { aborted.resolve(reason); } });
  const sink = structuredClone(source, { transfer:[source] });
  const value = {
    [kClone]() { return { data:{}, deserializeInfo:'unavailable:Packet' }; },
  };
  markTransferMode(value, true, false);
  const writer = sink.getWriter();
  const closed = assert.rejects(writer.closed, error => {
    failures.push(error.code);
    return error.name === 'DataCloneError';
  });
  // The post itself succeeds. Deserialization fails at the receiving end.
  await writer.write(value);
  await closed;
  const error = await aborted.promise;
  assert.equal(error.name, 'DataCloneError');
  failures.push(error.code);
  assert.deepEqual(failures, [25, 25]);
  console.log('decode', failures.join(','));
}

let complete = false;
const deadline = setTimeout(() => assert.fail('message delivery timed out'), 5000);
process.on('exit', () => assert(complete));
(async () => {
  await roundTrip();
  await decodeError();
  complete = true;
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => clearTimeout(deadline));
