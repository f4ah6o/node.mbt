'use strict';

const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { setTimeout: delay, setImmediate: immediate, setInterval: every, scheduler } = require('node:timers/promises');

async function observe(fn) {
  let result;
  try { result = fn(); }
  catch (error) { console.log('throw', error.name, error.code, error.message); return; }
  try { console.log('resolve', await result); }
  catch (error) { console.log('reject', error.name, error.code, error.message, error.cause); }
}

async function main() {
  for (const fn of [
    opts => delay(1, 'timer', opts), opts => immediate('check', opts),
    opts => scheduler.wait(1, opts), opts => every(1, 'tick', opts).next(),
  ]) {
    for (const bad of [null, [], 'string', { signal: {} }, { ref: 1 }]) await observe(() => fn(bad));
    const log = [];
    const stopped = AbortSignal.abort('stopped');
    await observe(() => fn({
      get signal() { log.push('signal'); return stopped; },
      get ref() { log.push('ref'); return true; },
    }));
    console.log(log.join(','));
    const controller = new AbortController();
    const { signal } = controller;
    signal.addEventListener('abort', event => event.stopImmediatePropagation());
    const waiting = fn({ signal });
    controller.abort('reason');
    await observe(() => waiting);
    assert.equal(getEventListeners(signal, 'abort').length, 1);
  }
  const { signal } = new AbortController();
  const iterator = every(1, 'tick', { signal });
  console.log(await iterator.next());
  await iterator.return();
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  await observe(() => scheduler.wait.call({}, 1));
  await observe(() => scheduler.yield.call({}));
  await observe(() => new scheduler.constructor());
  await observe(() => delay('1'));
  await observe(() => immediate('done', { signal }));
  assert.equal(getEventListeners(signal, 'abort').length, 0);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
