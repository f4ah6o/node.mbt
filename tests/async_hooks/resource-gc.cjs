'use strict';
// Run with --expose_gc. A WeakRef observes the object without keeping it alive.
// Use explicit turns so that neither runtime depends on GC scheduling.
const { AsyncResource, createHook } = require('node:async_hooks');
const types = new Map();
const events = [];
const hook = createHook({
  init(id, type) {
    if (type.startsWith('TEST_')) types.set(id, type);
  },
  destroy(id) {
    if (types.has(id)) events.push(types.get(id));
  },
}).enable();

const refs = ['auto', 'manual', 'explicit', 'twice'].map(mode => {
  const res = new AsyncResource('TEST_' + mode, { requireManualDestroy:mode === 'manual' });
  if (mode === 'explicit' || mode === 'twice') res.emitDestroy();
  if (mode === 'twice') res.emitDestroy();
  return new WeakRef(res);
});
(async () => {
  for (let i = 0; i < 9; ++i) {
    await new Promise(resolve => setImmediate(() => { gc(); resolve(); }));
  }
  hook.disable();
  console.log(JSON.stringify([refs.map(ref => !!ref.deref()), events.sort()]));
  console.log('complete');
})().catch(error => { console.error(error); process.exitCode = 1; });
