import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
const store = new AsyncLocalStorage();
const read = () => store.getStore()?.id ?? 'unset';
const pending = [];
const {promise,resolve} = Promise.withResolvers();
for (let id = 0; id < 32; id++) {
  pending.push(store.run({id}, async () => {
    const seen = [read()];
    await promise;
    seen.push(read());
    await delay(1);
    seen.push(read());
    await Promise.resolve().then(() => Promise.resolve());
    seen.push(read());
    return seen.every(entry => entry === id);
  }));
}
store.run({id:'other'}, resolve);
console.log(JSON.stringify([read(), (await Promise.all(pending)).filter(Boolean).length, read()]));
const result = await store.run({id:1}, async () => {
  const before = read();
  await Promise.resolve();
  store.enterWith({id:2});
  await delay(1);
  return [before, read()];
});
console.log(JSON.stringify([result,read()]));
console.log('complete');
