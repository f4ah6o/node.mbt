'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const vm = require('node:vm');
const store = new AsyncLocalStorage({defaultValue:'outside'});
function launch(value) {
  const context = vm.createContext({store, value, tick:setImmediate});
  return store.run('parent', () => vm.runInContext(`
    const start = store.getStore();
    store.run(value,async () => {
      const before = store.getStore();
      await 0;
      const first = store.getStore();
      await new Promise(resolve => tick(resolve));
      return [start, before, first, store.getStore()];
    })
  `, context));
}
Promise.all([launch('alpha'),launch('beta')]).then(rows=>{
  console.log(JSON.stringify([rows,store.getStore()]));
  console.log('complete');
}, error => { console.error(error); process.exitCode=1; });
