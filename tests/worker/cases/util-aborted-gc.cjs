'use strict';

const assert = require('node:assert/strict');
const { getEventListeners, listenerCount, setMaxListeners } = require('node:events');
const { setImmediate: turn } = require('node:timers/promises');
const { aborted } = require('node:util');

function subscribe(signal, events) {
  const resource = {};
  aborted(signal, resource).then(event => events.push(event.type));
  return new WeakRef(resource);
}

async function dispatch(keepListener) {
  const { signal } = new AbortController();
  const events = [];
  const ref = subscribe(signal, events);
  const saved = keepListener ? getEventListeners(signal, 'abort')[0] : undefined;
  await turn();
  gc();
  assert.equal(ref.deref(), undefined);
  // A collected listener can still have a pending cleanup task. Dispatch
  // consumes the once registration synchronously in either case.
  assert.deepEqual(getEventListeners(signal, 'abort'), [saved]);
  signal.dispatchEvent(new Event('abort'));
  assert.equal(listenerCount(signal, 'abort'), 0);
  await turn();
  assert.deepEqual(events, keepListener ? ['abort'] : []);
  console.log('delivered', keepListener, events.length);
}

function observe(source, resource) {
  const signal = AbortSignal.any([source]);
  return { signal: new WeakRef(signal), waiting: aborted(signal, resource) };
}

async function checkCounts() {
  const { signal } = new AbortController();
  setMaxListeners(2, signal);
  const events = [];
  for (let index = 0; index < 5; index++) {
    const ref = subscribe(signal, events);
    await turn();
    gc();
    assert.equal(ref.deref(), undefined);
    // The prior turn's dead registration has already been removed.
    assert.equal(listenerCount(signal, 'abort'), 1);
  }
  await turn();
  assert.equal(listenerCount(signal, 'abort'), 0);
  assert.deepEqual(events, []);
}

async function run() {
  await dispatch(false);
  await dispatch(true);
  await checkCounts();
  const controller = new AbortController();
  const resource = {};
  const { signal, waiting } = observe(controller.signal, resource);
  let resolved = false;
  waiting.then(() => { resolved = true; });
  for (let attempt = 0; attempt < 10; attempt++) {
    await turn();
    gc();
    if (!signal.deref()) break;
  }
  assert.equal(signal.deref(), undefined);
  controller.abort();
  await turn();
  assert.equal(resolved, false);
  console.log('released', Object.keys(resource).length);
}
run().catch(error => { console.error(error); process.exitCode = 1; });
