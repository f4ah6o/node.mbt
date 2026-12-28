'use strict';

const assert = require('node:assert/strict');
const { createHook } = require('node:async_hooks');
const { setImmediate: turn } = require('node:timers/promises');
const vm = require('node:vm');
const { MessageChannel, moveMessagePortToContext } = require('node:worker_threads');

function transfer(context) {
  const { port1, port2 } = new MessageChannel();
  const moved = moveMessagePortToContext(port1, context);
  const refs = [port1, moved, port2].map(port => new WeakRef(port));
  port1.close();
  moved.close();
  port2.close();
  return refs;
}

async function run() {
  const context = vm.createContext({});
  const live = new Set();
  let destroyed = 0;
  const hook = createHook({
    init(id, type) { if (type === 'MESSAGEPORT') live.add(id); },
    destroy(id) { if (live.delete(id)) destroyed++; },
  }).enable();
  try {
    const refs = [...transfer(context), ...transfer(context)];
    assert.equal(live.size, refs.length);
    const collected = () => refs.every(ref => ref.deref() === undefined);
    for (let attempt = 0; attempt < 10; attempt++) {
      await turn();
      gc();
      if (!live.size && collected()) break;
    }
    assert.equal(live.size, 0);
    assert.equal(destroyed, refs.length);
    assert.ok(collected());
    console.log('released', destroyed);
  } finally {
    hook.disable();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
