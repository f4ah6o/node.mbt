'use strict';
const { once, getEventListeners, addAbortListener, EventEmitter } = require('events');
const controller = new AbortController(), { signal } = controller;
const combined = AbortSignal.any([signal, new AbortController().signal]);
const log = [];
const target = new EventTarget();
const event = new CustomEvent('ready', {detail: { n:4 }, cancelable:true});
function report(e) {
  log.push([this === target, e.currentTarget === target, e.target === target, e.eventPhase, e.detail.n, e.composedPath().length]);
  e.preventDefault();
}
target.addEventListener('ready', report, {once:true});
target.addEventListener('ready', report);
target.addEventListener('ready', () => log.push('transient'), { signal });
log.push(target.dispatchEvent(event), target.dispatchEvent(event));
log.push(getEventListeners(target, 'ready').length);
const ee = new EventEmitter();
const wait = once(ee, 'answer', {signal});
signal.addEventListener('abort', (e) => {log.push([e.type, e.isTrusted]); e.stopImmediatePropagation()});
addAbortListener(signal, () => log.push('always'));
controller.abort('reason');
controller.abort('ignored');
log.push(combined.aborted, combined.reason, signal.aborted, signal.reason);
log.push(getEventListeners(target, 'ready').length);
try { signal.throwIfAborted(); } catch (err) { log.push(err); }
const aborted = AbortSignal.abort();
log.push([aborted.reason.name, aborted.reason.message, aborted.reason.code]);
wait.then(() => { throw Error('unexpected resolution'); }, err => {
  log.push([err.name,err.code,err.cause,ee.listenerCount('error')]);
  console.log(JSON.stringify(log));
});
