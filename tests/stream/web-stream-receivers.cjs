'use strict';

const assert = require('node:assert/strict');
const { ReadableStream, WritableStream, WritableStreamDefaultWriter,
  WritableStreamDefaultController, TransformStream,
  TransformStreamDefaultController } = require('node:stream/web');

async function invalidReceivers() {
  const invalid = { name:'TypeError', code:'ERR_INVALID_THIS' };
  const wrong = new ReadableStream().getReader();
  for (const key of ['abort', 'close']) {
    await assert.rejects(WritableStream.prototype[key].call(wrong), invalid);
  }
  for (const key of ['write', 'close', 'abort']) {
    await assert.rejects(WritableStreamDefaultWriter.prototype[key].call(wrong), invalid);
  }
  for (const key of ['closed', 'ready']) {
    await assert.rejects(Reflect.get(WritableStreamDefaultWriter.prototype, key, wrong), invalid);
  }
  assert.throws(() => WritableStream.prototype.getWriter.call(wrong), invalid);
  assert.throws(() => Reflect.get(WritableStreamDefaultWriter.prototype, 'desiredSize', wrong), invalid);
  assert.throws(() => WritableStreamDefaultWriter.prototype.releaseLock.call(wrong), invalid);
  let read;
  new ReadableStream({ start(c) { read = c; } });
  assert.throws(() => WritableStreamDefaultController.prototype.error.call(read), invalid);
  for (const key of ['error', 'enqueue', 'terminate']) {
    assert.throws(() => TransformStreamDefaultController.prototype[key].call(read), invalid);
  }
  wrong.releaseLock();
  console.log('receiver checks');
}

function dictionaries() {
  const seen = [];
  const keys = ['type', 'start', 'write'];
  try {
    for (const key of keys) {
      Object.defineProperty(Object.prototype, key, {
        configurable:true,
        get() { seen.push('get ' + key); },
        set() { seen.push('set ' + key); },
      });
    }
    new TransformStream();
    new WritableStream();
    new ReadableStream();
    new TransformStream({ transform(chunk, controller) { controller.enqueue(chunk); } });
  } finally {
    for (const key of keys) delete Object.prototype[key];
  }
  // The supplied transformer can inherit start. Internal dictionaries cannot.
  assert.deepEqual(seen, ['get start']);
  console.log(seen.join(','));
}

let complete = false;
process.on('exit', () => assert(complete));
(async () => {
  await invalidReceivers();
  dictionaries();
  const writer = new WritableStream().getWriter();
  writer.releaseLock();
  await assert.rejects(writer.ready, { code:'ERR_INVALID_STATE', message:/released/ });
  await assert.rejects(writer.write(1), { code:'ERR_INVALID_STATE', message:/not bound/ });
  complete = true;
})().catch(error => { console.error(error); process.exitCode = 1; });
