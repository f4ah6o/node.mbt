'use strict';

// Run with --expose-internals --no-warnings.
const assert = require('node:assert/strict');
const { kTransfer, kTransferList, kDeserialize } = require('internal/worker/js_transferable');
const { TransferredReadableStream } = require('internal/webstreams/readablestream');
const { TransferredWritableStream } = require('internal/webstreams/writablestream');
const { TransferredTransformStream } = require('internal/webstreams/transformstream');

function transfer(stream, Ctor) {
  const list = stream[kTransferList]();
  const info = stream[kTransfer]();
  const target = new Ctor();
  target[kDeserialize](info.data);
  if (info.data.port) assert.equal(list[0], info.data.port);
  else assert.deepEqual(list, [info.data.readable, info.data.writable]);
  console.log(info.deserializeInfo, list.length);
  return target;
}

// A transferred sink may unref its transport after accepting close, before
// the original sink has run its close callback. Keep the test alive until then.
const deadline = setTimeout(() => assert.fail('stream transfer timed out'), 5000);
let complete = false;
process.on('exit', () => assert(complete));
(async () => {
  const src = new ReadableStream({
    start(c) { c.enqueue(Uint8Array.of(4, 5)); c.close(); },
  });
  const reader = src.getReader();
  assert.throws(() => src[kTransfer](), { name:'DataCloneError', code:25 });
  reader.releaseLock();
  const received = transfer(src, TransferredReadableStream);
  const values = [];
  for await (const value of received) values.push(...value);
  assert.deepEqual(values, [4, 5]);

  const finished = Promise.withResolvers();
  const sink = new WritableStream({
    write(value) { values.push(value); },
    close() { finished.resolve(); },
  });
  const writer = transfer(sink, TransferredWritableStream).getWriter();
  await writer.write(6);
  await writer.close();
  await finished.promise;
  assert.deepEqual(values, [4, 5, 6]);

  const transform = transfer(new TransformStream({
    transform(value, c) { c.enqueue(value + 1); },
  }), TransferredTransformStream);
  const out = transform.readable.getReader();
  const input = transform.writable.getWriter();
  const [result] = await Promise.all([out.read(), input.write(6)]);
  assert.equal(result.value, 7);
  await input.close();
  assert((await out.read()).done);
  console.log(values.join(','), result.value);
  complete = true;
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => clearTimeout(deadline));
