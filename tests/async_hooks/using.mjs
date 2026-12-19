import {AsyncLocalStorage} from 'node:async_hooks';
const log = [];
const store = new AsyncLocalStorage({defaultValue:'outer'});
const disposable = value => ({
  async [Symbol.asyncDispose]() {
    log.push('begin:' + value);
    await Promise.resolve();
    log.push('end:' + value);
  },
});
async function run() {
  using scope = store.withScope('inner');
  await using resource = disposable(store.getStore());
  log.push(store.getStore());
  return 'returned';
}
log.push(await run());
log.push(store.getStore());
{
  await using fallback = { [Symbol.dispose]() { log.push('fallback'); } };
  await using first = disposable('1'), second = disposable('2');
  await using empty = null;
}
try {
  await using nested = {
    async [Symbol.asyncDispose]() {
      await 0;
      throw new Error('during close');
    },
  };
  throw new Error('during body');
} catch (err) {
  log.push([err.name,err.error?.message,err.suppressed?.message]);
}
await using last = {
  async [Symbol.asyncDispose]() {
    log.push('module');
    await 0;
    console.log(JSON.stringify(log));
    console.log('complete');
  },
};
