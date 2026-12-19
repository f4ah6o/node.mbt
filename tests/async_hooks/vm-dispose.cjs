'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const vm = require('node:vm');
const store = new AsyncLocalStorage({defaultValue:'outside'});
const log = [];
const context = vm.createContext({
  store, log, tick:setImmediate, sync:Symbol.dispose, asyncKey:Symbol.asyncDispose,
});
const pending = vm.runInContext(`(async () => {
  log.push(Symbol.dispose === sync, Symbol.asyncDispose === asyncKey);
  {
    using scope = store.withScope('inside');
    using a = { [Symbol.dispose]() { log.push('sync:' + store.getStore()); } };
    await using b = {
      async [Symbol.asyncDispose]() {
        await new Promise(resolve => tick(resolve));
        log.push('async:' + store.getStore());
      }
    };
    log.push('body:' + store.getStore());
  }
  log.push('after:' + store.getStore());
})()`, context);
pending.then(() => {
  console.log(JSON.stringify(log));
  console.log('complete');
}, err => { console.error(err); process.exitCode=1; });
