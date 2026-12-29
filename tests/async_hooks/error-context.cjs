'use strict';
const assert = require('node:assert/strict');
const { AsyncLocalStorage, AsyncResource, createHook, executionAsyncResource } =
  require('node:async_hooks');
const local = new AsyncLocalStorage();
const observed = [];
function record(event, reason, promise) {
  observed.push([event, reason?.message ?? reason, local.getStore(),
    promise === executionAsyncResource()]);
}
function once(event, schedule) {
  return new Promise(resolve => {
    process.once(event, (error, promise) => {
      record(event, error, promise);
      resolve();
    });
    schedule();
  });
}
async function check() {
  for (const enabled of [false, true]) {
    const hook = createHook({ init() {} });
    if (enabled) hook.enable();
    try {
      let reject;
      const pending = local.run('creation', () => new Promise((_, r) => { reject = r; }));
      await once('unhandledRejection', () => local.run('settlement', () => {
        setImmediate(() => reject('delayed'));
      }));
      assert.deepEqual(observed.at(-1), ['unhandledRejection', 'delayed', 'settlement', enabled]);
      assert.equal(local.getStore(), undefined);
      await once('rejectionHandled', () => local.run('handled', () => pending.catch(() => {})));
      assert.equal(observed.at(-1)[2], undefined);
      await once('unhandledRejection', () => local.run('continuation', () => {
        Promise.resolve().then(() => { throw Error('chain'); });
      }));
      assert.deepEqual(observed.at(-1), ['unhandledRejection', 'chain', 'continuation', enabled]);
      assert.equal(local.getStore(), undefined);
    } finally {
      hook.disable();
    }
  }

  process.on('uncaughtExceptionMonitor', recordMonitor);
  function recordMonitor(error) { record('monitor', error); }
  try {
    for (const [name, schedule] of [
      ['timer', setTimeout], ['immediate', setImmediate],
      ['tick', process.nextTick], ['microtask', queueMicrotask],
    ]) {
      await once('uncaughtException', () => local.run(name, () => schedule(() => {
        throw name === 'timer' ? 17 : new Error(name);
      })));
      assert.equal(local.getStore(), undefined);
      assert.deepEqual(observed.slice(-2).map(e => e[2]), [name, name]);
    }
  } finally {
    process.off('uncaughtExceptionMonitor', recordMonitor);
  }

  // Ordinary synchronous throws remain catchable by the caller.
  const resource = local.run('captured', () => new AsyncResource('ordinary'));
  assert.throws(() => resource.runInAsyncScope(() => { throw Error('ordinary'); }), /ordinary/);
  assert.equal(local.getStore(), undefined);
  resource.emitDestroy();

  assert.equal(observed.length, 14);
  console.log(JSON.stringify(observed));
}
const timeout = setTimeout(() => { console.error('missing process notification'); process.exit(1); }, 4000);
check().then(() => clearTimeout(timeout), error => {
  clearTimeout(timeout);
  console.error(error);
  process.exitCode = 1;
});
