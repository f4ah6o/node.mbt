'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { inspect } = require('node:util');
const { MessageChannel, MessagePort } = require('node:worker_threads');

function check(port, active, refed) {
  const state = port[inspect.custom]();
  assert.equal(Object.getPrototypeOf(state), MessagePort.prototype);
  assert.equal(state.active, active);
  assert.equal(Object.hasOwn(state, 'refed'), active);
  assert.equal(state.refed, refed);
  assert.equal(state.note, port.note);
  assert.equal(state.extra, port.extra);
  console.log(active, refed, state.note);
}

async function main() {
  const { port1: port, port2: peer } = new MessageChannel();
  check(port, true, false);
  port.note = 'local';
  port.extra = { visible: true };
  port.ref();
  Object.defineProperty(port, 'hasRef', { value: () => false });
  check(port, true, true);
  const closed = once(port, 'close');
  port.close();
  check(port, true, true);
  await closed;
  check(port, true, false);
  await new Promise(resolve => setImmediate(resolve));
  check(port, false, undefined);
  peer.close();

  const { port1: original, port2: other } = new MessageChannel();
  original.note = 'original';
  original.ref();
  const detached = once(original, 'close');
  const moved = structuredClone(original, { transfer: [original] });
  check(original, true, true);
  check(moved, true, false);
  await detached;
  check(original, true, false);
  moved.close();
  other.close();
  const inspectPort = MessagePort.prototype[inspect.custom];
  const receiver = Object.create(MessagePort.prototype);
  assert.equal(inspectPort.call(receiver), receiver);
}

main().catch(err => { console.error(err); process.exitCode = 1; });
