'use strict';

const { transferableAbortController, transferableAbortSignal } = require('node:util');
const { setInterval: interval } = require('node:timers/promises');

function failure(fn) {
  try { fn(); return 'unexpected success'; }
  catch (error) { return [error.name, error.code]; }
}

(async () => {
  const reason = { status: 'complete' };
  const signal = AbortSignal.abort(reason);
  const marked = transferableAbortSignal(signal);
  const copy = structuredClone([marked, marked, reason], { transfer: [marked] });
  console.log('aborted', marked === signal, copy[0] instanceof AbortSignal, copy[0].aborted,
    copy[0] === copy[1], copy[0].reason === copy[2], copy[0].reason !== reason, copy[2].status);
  const ctrl = transferableAbortController();
  const source = ctrl.signal;
  console.log('invalid', failure(() => structuredClone(source)),
    failure(() => structuredClone(source, { transfer: [source, source] })),
    failure(() => structuredClone([source, () => {}], { transfer: [source] })));
  const clone = () => structuredClone(source, { transfer: [source] });
  const a = clone(), b = clone();
  console.log('pending', a instanceof AbortSignal, b instanceof AbortSignal, a !== b,
    a !== source, a.aborted, b.aborted);
  const watch = s => new Promise(resolve => s.addEventListener('abort', () => resolve(s.reason.status)));
  const aborted = Promise.all([watch(source), watch(a), watch(b)]);
  // The pending signal channels do not keep either runtime alive.
  const timeout = setTimeout(() => { throw new Error('AbortSignal delivery timed out'); }, 1500);
  ctrl.abort({ status: 'aborted' });
  console.log('delivery', await aborted, a.reason !== b.reason, a.reason !== source.reason);
  clearTimeout(timeout);

  const controller = new AbortController();
  const it = interval(5, 'tick', { signal: controller.signal });
  const one = await it.next();
  const two = await it.next();
  controller.abort('stop');
  try { await it.next(); }
  catch (e) { console.log('interval', one.value, two.value, e.name, e.code, e.cause); }
  const early = interval(1000, null, { signal: AbortSignal.abort(23) });
  try { await early.next(); }
  catch (e) { console.log('early', e.name, e.code, e.cause); }
  for await (const value of interval(5, 'done')) {
    console.log('return', value);
    break;
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
