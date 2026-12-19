'use strict';
const {AsyncLocalStorage} = require('node:async_hooks');
const fs = require('node:fs');
const store = new AsyncLocalStorage({name:'request', defaultValue:'outside'});
const nested = new AsyncLocalStorage();
const print = output => console.log(JSON.stringify(output));
const label = () => store.getStore()?.name ?? store.getStore() ?? 'missing';
const observe = schedule => new Promise((resolve,reject) => {
  schedule(err => err ? reject(err) : resolve(label()));
});

async function probe(name, gate) {
  const request = { name };
  request.self = request;
  return store.run(request, async () => {
    const values = [label(),store.getStore().self === request];
    values.push(await gate.then(() => label()));
    await gate;
    values.push(label());
    await {then(resolve){resolve(label());}};
    values.push(label());
    try { await Promise.reject(new Error('expected')); } catch { values.push(label()); }
    values.push(await observe(fn=>process.nextTick(fn)));
    values.push(await observe(fn=>queueMicrotask(fn)));
    values.push(await observe(fn=>setImmediate(fn)));
    values.push(await observe(fn=>setTimeout(fn,1)));
    values.push(await observe(fn=>fs.readFile(__filename,fn)));
    await fs.promises.readFile(__filename);
    values.push(label());
    values.push(await nested.run(name+':inner', async () => {
      await Promise.resolve();
      return [label(),nested.getStore(),store.exit(label)];
    }));
    values.push(nested.getStore() === undefined,label());
    return values;
  });
}

(async () => {
  let release;
  const pending = new Promise(resolve => {release=resolve});
  const first = probe('left', pending);
  const second = probe('right', pending);
  print([store.name,label()]);
  store.run({name:'resolver'}, release);
  print(await Promise.all([first,second]));
  try { store.run(null, () => { throw Error('test'); }); } catch { print(label()); }
  const delayed = store.run({name:'snapshot'},()=>AsyncLocalStorage.snapshot());
  const bound = store.run({name:'bound'},()=>AsyncLocalStorage.bind(label));
  print(store.run({name:'later'},()=>[bound(),delayed(label),label()]));
  store.enterWith('long-lived');
  const scope = store.withScope('in-scope');
  await 0;
  print(label());
  scope[Symbol.dispose]();
  print(label());
  store.disable();
  print(label());
  console.log('complete');
})().catch(err=>{console.error(err);process.exitCode=1;});
