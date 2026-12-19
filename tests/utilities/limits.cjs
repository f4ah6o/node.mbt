'use strict';
const { debounce, throttle } = require('node:util');
const assert = require('node:assert/strict');
const print = (...args) => console.log(JSON.stringify(args));

(async () => {
  const calls = [];
  function operation(value) {
    calls.push([this === wrapped, value]);
    return value;
  }
  const wrapped = debounce(operation, 10000, { leading: true });
  const a = wrapped('now');
  const b = wrapped('queued');
  const c = wrapped('latest');
  print(wrapped.name, wrapped.length, wrapped.pendingCount, wrapped.pending === c);
  wrapped.flush();
  print(await Promise.all([a, b, c]), calls, wrapped.pending);
  wrapped.cancel();
  const gate = Promise.withResolvers();
  const limit = throttle(async n => {
    if (n === 1) await gate.promise;
    return n;
  }, 3, 5000, { concurrency: 1, maxPending: 1, strict: true });
  const first = limit(1);
  const second = limit(2);
  await assert.rejects(limit(3), { code: 'ERR_THROTTLED' });
  print(limit.activeCount, limit.pendingCount, limit.pending === second, limit.hasImmediateCapacity());
  gate.resolve();
  print(await Promise.all([first, second]), limit.activeCount, limit.pendingCount);
  const controller = new AbortController();
  const filter = debounce(() => assert.fail('cancelled call ran'), 5000, { signal: controller.signal });
  const pending = filter();
  controller.abort('reason');
  for (const promise of [pending, filter()]) {
    try { await promise; } catch (e) { print(e.code, e.name, e.cause); }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
