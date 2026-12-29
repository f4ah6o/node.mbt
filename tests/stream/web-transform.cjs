'use strict';

const assert = require('node:assert/strict');
const { inspect } = require('node:util');
const { TextDecoderStream, TextEncoderStream, TransformStream } = require('node:stream/web');

// A stream with no active handles can drop out of the event loop while a
// write is waiting for a read that was already issued.
let complete = false;
process.on('exit', () => assert.ok(complete));

async function filter(highWaterMark) {
  const events = [];
  const transform = new TransformStream({
    transform(value, controller) {
      events.push('write ' + value);
      if (value % 2) controller.enqueue(value);
    },
    flush(controller) { controller.enqueue('last'); },
  }, {}, { highWaterMark });
  const reader = transform.readable.getReader();
  const writer = transform.writable.getWriter();
  const pending = [reader.read(), reader.read(), reader.read()].map(async read => {
    const item = await read;
    events.push('read ' + item.value);
    return item.value;
  });
  console.log(inspect(reader));
  for (let i = 0; i < 5; i++) {
    await writer.write(i);
    events.push('sent ' + i);
  }
  await writer.close();
  assert.deepEqual(await Promise.all(pending), [1, 3, 'last']);
  console.log(events.join(','));
  console.log(inspect(transform));
  reader.releaseLock();
  writer.releaseLock();
}

async function startFailure() {
  let fail;
  const cause = new Error('start failed');
  const stream = new TransformStream({
    start() { return new Promise((resolve, reject) => { fail = reject; }); },
  });
  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();
  const operations = [reader.read(), writer.write('first'), reader.closed, writer.closed];
  fail(cause);
  for (const result of await Promise.allSettled(operations)) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason, cause);
  }
  console.log(inspect(stream));
}

(async () => {
  for (const size of [0, 2]) await filter(size);
  await startFailure();
  for (const transform of [new TextDecoderStream('utf-16be', { fatal: true }), new TextEncoderStream()]) {
    const reader = transform.readable.getReader();
    const writer = transform.writable.getWriter();
    console.log(inspect(transform), inspect(transform, { depth: 1 }));
    assert.throws(() => transform[inspect.custom].call(null), { code: 'ERR_INVALID_THIS' });
    await writer.close();
    assert.equal((await reader.read()).done, true);
    reader.releaseLock();
    writer.releaseLock();
    console.log(inspect(transform));
  }
  complete = true;
})().catch(err => { console.error(err); process.exitCode = 1; });
