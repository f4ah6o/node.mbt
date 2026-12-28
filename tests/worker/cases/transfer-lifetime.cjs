'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { MessageChannel } = require('node:worker_threads');

async function move(stream, ports) {
  const { port1, port2 } = new MessageChannel();
  const delivery = new Promise(resolve => { port2.onmessage = resolve; });
  port1.postMessage(stream, [stream]);
  const event = await delivery;
  port1.close();
  port2.close();
  assert.equal(event.ports.length, 2);
  for (const port of event.ports) {
    assert.equal(port.hasRef(), false);
    ports.push(port);
  }
  return event.data;
}

async function check(mode) {
  const ports = [];
  const canceled = [];
  const flushing = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const pair = new TransformStream({
    transform(value, controller) {
      if (mode === 'terminate') controller.terminate();
      else controller.enqueue(value + 1);
    },
    async flush(controller) {
      if (mode === 'flush') {
        flushing.resolve();
        await finish.promise;
        controller.enqueue('end');
      }
    },
    cancel(reason) { canceled.push(reason); },
  });
  let moved = await move(pair, ports);
  if (mode === 'forward') moved = await move(moved, ports);
  const closed = Promise.all(ports.map(port => once(port, 'close')));
  const reader = moved.readable.getReader();
  const writer = moved.writable.getWriter();
  const done = promise => promise.then(() => undefined, error => error);
  const readerClosed = done(reader.closed);
  const writerClosed = done(writer.closed);
  const reading = reader.read();
  if (mode === 'cancel') {
    await reader.cancel('reader');
    assert.equal((await reading).done, true);
    assert.equal(await readerClosed, undefined);
    assert.equal(await writerClosed, 'reader');
  } else if (mode === 'abort') {
    const result = done(reading);
    await writer.abort('writer');
    assert.equal(await result, 'writer');
    assert.equal(await readerClosed, 'writer');
    assert.equal(await writerClosed, 'writer');
  } else if (mode === 'terminate') {
    await writer.write(3);
    assert.equal((await reading).done, true);
    assert.equal(await readerClosed, undefined);
    const error = await writerClosed;
    assert(error instanceof TypeError);
    assert.equal(error.message, 'Invalid state: TransformStream has been terminated');
  } else {
    await writer.write(3);
    assert.deepEqual(await reading, { value: 4, done: false });
    const next = reader.read();
    await writer.close();
    if (mode === 'flush') {
      await flushing.promise;
      assert.equal(ports[0].hasRef(), true);
      finish.resolve();
      assert.deepEqual(await next, { value: 'end', done: false });
      assert.equal((await reader.read()).done, true);
    } else {
      assert.equal((await next).done, true);
    }
    assert.equal(await readerClosed, undefined);
    assert.equal(await writerClosed, undefined);
  }
  await closed;
  for (const port of ports) assert.equal(port.hasRef(), false);
  assert.equal(pair.readable.locked, false);
  assert.equal(pair.writable.locked, false);
  assert.deepEqual(canceled, mode === 'cancel' ? ['reader'] : mode === 'abort' ? ['writer'] : []);
  console.log(mode, ports.length, 'closed');
}

async function main() {
  for (const mode of ['forward', 'cancel', 'abort', 'flush', 'terminate']) await check(mode);
}

const watchdog = setTimeout(() => assert.fail('unclosed stream port'), 3000);
main().finally(() => clearTimeout(watchdog)).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
