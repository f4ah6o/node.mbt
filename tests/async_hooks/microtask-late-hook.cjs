'use strict';
const { createHook, executionAsyncId, executionAsyncResource } = require('node:async_hooks');

// A microtask queued before any hook is enabled does not own a Microtask
// async resource. Enabling hooks before it runs must not invent an id-zero
// resource for it; a timer scheduled in the same state is still observed.
const events = [];
queueMicrotask(() => {
  events.push(['microtask', executionAsyncId(), typeof executionAsyncResource()]);
});
const timer = setTimeout(() => {
  hook.disable();
  clearTimeout(timer);
  console.log(JSON.stringify(events));
  console.log('complete');
}, 5);
const hook = createHook({
  init(id, type) { if (type === 'Microtask') events.push(['init-microtask']); },
  before(id) { if (id === 0) events.push(['before-zero']); },
  after(id) { if (id === 0) events.push(['after-zero']); },
}).enable();
