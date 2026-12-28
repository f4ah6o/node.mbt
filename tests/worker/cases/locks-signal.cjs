'use strict';

const assert = require('node:assert/strict');
const diagnostics = require('node:diagnostics_channel');
const { locks } = require('node:worker_threads');

async function run() {
  const events = [];
  for (const key of ['start', 'grant', 'end']) {
    diagnostics.subscribe('locks.request.' + key, ({ name, error }) =>
      events.push([name, key, error?.name]));
  }

  // The callback of an immediately available, abortable request starts in
  // a microtask. A synchronous abort wins even when the name was free.
  const early = new AbortController();
  let calls = 0;
  const request = locks.request('early', { signal: early.signal }, () => { calls++; });
  early.abort('early-cancel');
  await assert.rejects(request, reason => reason === 'early-cancel');
  assert.equal(calls, 0);
  for (const reason of [false, null, 0, '']) {
    const signal = AbortSignal.abort(reason);
    const pre = locks.request('pre-aborted', { signal }, () => { calls++; });
    await pre.then(() => assert.fail('expected a rejection'), value => assert.equal(value, reason));
    const interrupted = new AbortController();
    const current = locks.request('interrupt', { signal: interrupted.signal }, () => { calls++; });
    interrupted.abort(reason);
    await assert.rejects(current, { name: 'AbortError', code: 20 });
  }
  assert.equal(calls, 0);

  // A cancelled queued request rejects the caller now and consumes its
  // queue position without invoking the handler when the owner releases.
  let release;
  const holder = locks.request('held', () => new Promise(resolve => { release = resolve; }));
  const pending = new AbortController();
  const wait = locks.request('held', { signal: pending.signal }, () => { calls++; });
  const next = locks.request('held', lock => lock.name);
  pending.abort('queued-cancel');
  await assert.rejects(wait, reason => reason === 'queued-cancel');
  const { held, pending: queue } = await locks.query();
  assert.deepEqual([held.length, queue.length], [1, 2]);
  release();
  await holder;
  assert.equal(await next, 'held');
  assert.equal(calls, 0);

  const late = new AbortController();
  const value = await locks.request('late', { signal: late.signal }, async lock => {
    late.abort('already-running');
    await Promise.resolve();
    return lock.mode;
  });
  assert.equal(value, 'exclusive');
  assert.deepEqual(await locks.query(), { held: [], pending: [] });
  console.log(JSON.stringify(events));
}
run().catch(error => { console.error(error); process.exitCode = 1; });
