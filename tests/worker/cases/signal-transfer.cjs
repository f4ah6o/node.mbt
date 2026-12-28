'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { transferableAbortController } = require('node:util');
const { MessageChannel } = require('node:worker_threads');

async function check(viaPort, early) {
  const first = transferableAbortController();
  const second = transferableAbortController();
  const token = { request: 17 };
  function stop() {
    first.abort({ token, self: first.signal, other: second.signal });
    second.abort(first.signal);
  }
  if (early) stop();
  const input = {
    first: first.signal, second: second.signal, token,
    get last() { if (!early) stop(); return first.signal; },
  };
  const transfer = [first.signal, second.signal];
  let copy;
  if (viaPort) {
    const { port1, port2 } = new MessageChannel();
    const receive = new Promise(resolve => { port2.onmessage = resolve; });
    port1.postMessage(input, transfer);
    const event = await receive;
    copy = event.data;
    assert.equal(event.ports.length, early ? 0 : 2);
    for (const port of event.ports) port.close();
    port1.close();
    port2.close();
  } else {
    copy = structuredClone(input, { transfer });
  }
  assert.equal(copy.first.aborted, true);
  assert.equal(copy.second.aborted, true);
  assert.equal(copy.first, copy.last);
  assert.equal(copy.first.reason.self, copy.first);
  assert.equal(copy.first.reason.token, copy.token);
  assert.equal(copy.first.reason.other, copy.second);
  assert.equal(copy.second.reason, copy.first);
  console.log(viaPort, early, copy.token.request);
}

async function main() {
  for (const early of [true, false]) {
    await check(false, early);
    await check(true, early);
  }
  const controller = transferableAbortController();
  const bytes = new ArrayBuffer(8);
  assert.throws(() => structuredClone({
    signal: controller.signal, get late() { controller.abort(Symbol('bad')); return true; },
  }, { transfer: [controller.signal, bytes] }), { name: 'DataCloneError', code: 25 });
  assert.equal(bytes.byteLength, 0);
  const kept = new ArrayBuffer(8);
  const pending = transferableAbortController();
  assert.throws(() => structuredClone({
    signal: pending.signal, invalid: Symbol('bad'),
  }, { transfer: [pending.signal, kept] }), { name: 'DataCloneError', code: 25 });
  assert.equal(kept.byteLength, 8);
  const view = new Uint8Array(kept);
  const reason = { get length() { return kept.byteLength; }, buffer: kept };
  const result = structuredClone({
    kept, signal: pending.signal, get set() { view[0] = 5; pending.abort(reason); return true; },
  }, { transfer: [pending.signal, kept] });
  assert.equal(result.signal.reason.length, 0);
  assert.equal(result.signal.reason.buffer, result.kept);
  assert.equal(new Uint8Array(result.kept)[0], 5);
  const active = transferableAbortController();
  const copy = structuredClone(active.signal, { transfer: [active.signal] });
  const notification = once(copy, 'abort');
  active.abort(false);
  assert.equal(copy.aborted, false);
  await notification;
  assert.equal(copy.reason, false);
}

const watchdog = setTimeout(() => assert.fail('abort was not delivered'), 3000);
main().finally(() => clearTimeout(watchdog)).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
