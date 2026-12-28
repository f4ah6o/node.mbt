'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { transferableAbortController } = require('node:util');
const { MessageChannel, MessagePort, receiveMessageOnPort } = require('node:worker_threads');

async function check(aborted) {
  const { port1, port2 } = new MessageChannel();
  const a = new MessageChannel();
  const b = new MessageChannel();
  const stop = transferableAbortController();
  const reason = { code: 7 };
  if (aborted) stop.abort(reason);
  const pair = new TransformStream({ transform(value, controller) { controller.enqueue(value * 2); } });
  const input = new ReadableStream({ start(c) { c.enqueue('read'); c.close(); } });
  const got = new Promise(resolve => { port2.onmessage = resolve; });
  // Guest properties and transfer-list entries deliberately have different orders.
  port1.postMessage({
    first: a.port1, second: b.port1, signal: stop.signal, reason, input,
    sink: pair.writable, pair, source: pair.readable, alias: pair,
  }, [pair, stop.signal, b.port1, input, a.port1]);
  const { data, ports } = await got;
  assert.equal(ports.length, aborted ? 5 : 6);
  assert(ports.every(p => p instanceof MessagePort));
  assert.equal(new Set(ports).size, ports.length);
  assert.equal(ports[0], data.second);
  assert.equal(ports[1], data.first);
  data.first.postMessage('a');
  data.second.postMessage('b');
  assert.equal(receiveMessageOnPort(a.port2).message, 'a');
  assert.equal(receiveMessageOnPort(b.port2).message, 'b');
  assert.equal(data.signal.aborted, aborted);
  if (aborted) {
    assert.equal(data.signal.reason, data.reason);
  } else {
    const ready = once(data.signal, 'abort');
    stop.abort(false);
    await ready;
    assert.equal(data.signal.reason, false);
  }
  assert.equal(data.pair, data.alias);
  assert.equal(data.source, data.pair.readable);
  assert.equal(data.sink, data.pair.writable);
  assert.deepEqual(await Array.fromAsync(data.input), ['read']);
  const writing = data.sink.getWriter();
  const output = Array.fromAsync(data.source);
  await writing.write(8);
  await writing.close();
  assert.deepEqual(await output, [16]);
  console.log('transfer', aborted, ports.length);
  for (const p of [port1, port2, a.port2, b.port2, data.first, data.second]) p.close();
}

async function main() {
  const stream = new TransformStream();
  for (const side of [stream.readable, stream.writable]) {
    for (const transfer of [[stream, side], [side, stream]]) {
      assert.throws(() => structuredClone(stream, { transfer }), {
        name: 'DataCloneError', code: 25, message: 'The transfer list is invalid.',
      });
      assert.equal(stream.readable.locked, false);
      assert.equal(stream.writable.locked, false);
    }
  }
  let hold;
  assert.throws(() => structuredClone({
    stream,
    get late() {
      assert.equal(stream.readable.locked, false);
      hold = stream.writable.getWriter();
      return 1;
    },
  }, { transfer: [stream] }), {
    name: 'DataCloneError', code: 25, message: 'Cannot transfer a locked WritableStream',
  });
  assert.equal(stream.readable.locked, false);
  const moved = structuredClone({
    stream, get late() { hold.releaseLock(); return stream.writable; },
  }, { transfer: [stream] });
  assert.equal(moved.late, moved.stream.writable);
  assert.equal(stream.writable.locked, true);
  const drained = Array.fromAsync(moved.stream.readable);
  await moved.late.close();
  assert.deepEqual(await drained, []);
  await check(false);
  await check(true);
}

const watchdog = setTimeout(() => assert.fail('incomplete transfer'), 3000);
main().finally(() => clearTimeout(watchdog)).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
