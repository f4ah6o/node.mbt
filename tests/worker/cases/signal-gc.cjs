'use strict';

const assert = require('node:assert/strict');
const { listenerCount } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { MessageChannel } = require('node:worker_threads');

function listener() {}
function prepare(source, port) {
  const objects = [
    new EventTarget(),
    new AbortController().signal,
    AbortSignal.timeout(60000),
    AbortSignal.timeout(60000),
    AbortSignal.any([source]),
    AbortSignal.any([source]),
    AbortSignal.any([AbortSignal.timeout(60000)]),
  ];
  // The signal option is a weak association in both directions.
  objects[0].addEventListener('data', listener, { signal: source });
  port.addEventListener('data', listener, { signal: objects[1] });
  for (const index of [3, 5, 6]) objects[index].addEventListener('abort', listener);
  return objects.map(value => new WeakRef(value));
}

async function collectUntil(done) {
  // As in Node's test/common/gc.js, separate WeakRef reads by a turn.
  // Cleanup of a dead registration can run after its target is collected.
  for (let attempt = 0; attempt < 10; attempt++) {
    await nextTurn();
    gc();
    if (done()) return;
  }
  assert.fail('signal resources were not collected');
}

function connect(source) {
  const request = new AbortController();
  const chain = AbortSignal.any([source, source]);
  const nested = AbortSignal.any([source, request.signal, chain]);
  const slot = (target, name) => target[Object.getOwnPropertySymbols(target)
    .find(key => key.description === name)];
  const dependents = slot(source, 'kDependantSignals');
  const sources = slot(nested, 'kSourceSignals');
  assert.equal(dependents.size, 2);
  assert.equal(sources.size, 2);
  assert.deepEqual([...sources].map(ref => ref.deref() === source), [true, false]);
  assert.equal([...dependents].some(ref => ref.deref() === nested), true);
  nested.addEventListener('abort', listener);
  request.abort(0);
  assert.equal(nested.reason, 0);
  assert.equal(chain.aborted, false);
  return dependents;
}

async function run() {
  const { port1, port2 } = new MessageChannel();
  try {
    const controller = new AbortController();
    const refs = prepare(controller.signal, port1);
    const alive = () => refs.map(ref => ref.deref() !== undefined);
    await collectUntil(() => listenerCount(controller.signal, 'abort') === 0);
    assert.deepEqual(alive(), [false, false, false, true, false, true, true]);
    assert.equal(listenerCount(controller.signal, 'abort'), 0);
    assert.equal(port1.listenerCount('data'), 1);
    console.log('observed', alive().join(','));
    refs[3].deref().removeEventListener('abort', listener);
    refs[6].deref().removeEventListener('abort', listener);
    controller.abort('settled');
    await collectUntil(() => alive().every(value => !value));
    assert.ok(alive().every(value => !value));
    console.log('released', alive().join(','));
    const source = new AbortController();
    const dependents = connect(source.signal);
    await collectUntil(() => dependents.size === 0);
    assert.equal(source.signal.aborted, false);
    console.log('remaining', dependents.size);
  } finally {
    port1.close();
    port2.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
