'use strict';
// An already-aborted signal delivers a trusted abort Event on a microtask, and
// disposing the listener before that microtask runs suppresses the call.
const { addAbortListener } = require('node:events');
const signal = AbortSignal.abort('why');
let disposedCalled = false;
const disposable = addAbortListener(signal, () => { disposedCalled = true; });
disposable[Symbol.dispose]();
const events = [];
addAbortListener(signal, (event, ...rest) => {
  events.push([
    rest.length, event instanceof Event, event.type, event.target === signal,
    event.currentTarget === signal, event.eventPhase, event.isTrusted,
    event.bubbles, event.cancelable, event.defaultPrevented, event.srcElement === signal,
  ]);
});
const live = new AbortController();
let removedCalled = false;
const removed = addAbortListener(live.signal, () => { removedCalled = true; });
removed[Symbol.dispose]();
live.abort();
queueMicrotask(() => console.log(JSON.stringify({ disposedCalled, removedCalled, events })));
