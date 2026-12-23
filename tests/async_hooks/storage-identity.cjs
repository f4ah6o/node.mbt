'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

// Node skips entering a frame when run() receives the value that is already
// active. disable() and enterWith() inside that callback therefore affect the
// caller's frame (and tasks that already share it).
async function sameValue() {
  const store = new AsyncLocalStorage({ defaultValue: 'default' });
  const value = { name: 'same' };
  const seen = [];
  await store.run(value, () => {
    const sibling = Promise.resolve().then(() => store.getStore());
    seen.push(['sibling-scheduled', store.getStore() === value]);
    store.run(value, () => {
      seen.push(['nested-before', store.getStore() === value]);
      store.disable();
      seen.push(['nested-after-disable', store.getStore()]);
    });
    seen.push(['after-nested', store.getStore()]);
    return sibling.then(result => seen.push(['sibling', result]));
  });
  return seen;
}

async function enterWithSameValue() {
  const store = new AsyncLocalStorage({ defaultValue: 'default' });
  const seen = [];
  await store.run('same', async () => {
    store.run('same', () => { store.enterWith('changed'); });
    seen.push(['inside-outer', store.getStore()]);
  });
  seen.push(['outside', store.getStore()]);
  return seen;
}

// run() restores the value captured at entry. A snapshot taken before the
// nested run shares the entry frame and can disable that binding while the
// nested scope is still open; the restored value must not be lost.
function reentrantRestore() {
  const store = new AsyncLocalStorage({ defaultValue: 'default' });
  const seen = [];
  store.run('outer', () => {
    const snapshot = AsyncLocalStorage.snapshot();
    store.run('inner', () => {
      snapshot(() => { store.disable(); });
      seen.push(['inside-inner', store.getStore()]);
    });
    seen.push(['after-inner', store.getStore()]);
  });
  return seen;
}

// withScope() captures the previous store value. Disabling that value on the
// frame where the scope was opened must not change what dispose() restores.
async function scopePreviousValue() {
  const store = new AsyncLocalStorage({ defaultValue: 'default' });
  const seen = [];
  await new Promise(resolve => {
    store.run('outer', () => {
      process.nextTick(() => { store.disable(); });
      const scope = store.withScope('inner');
      process.nextTick(() => {
        scope.dispose();
        seen.push(['disposed', store.getStore()]);
        resolve();
      });
    });
  });
  seen.push(['outside', store.getStore()]);
  return seen;
}

(async () => {
  console.log(JSON.stringify([
    await sameValue(), await enterWithSameValue(), reentrantRestore(), await scopePreviousValue(),
  ]));
  console.log('complete');
})().catch(error => { console.error(error); process.exitCode = 1; });
