'use strict';
const {AsyncLocalStorage} = require('node:async_hooks');
const a = new AsyncLocalStorage({defaultValue:'outside'});
const b = new AsyncLocalStorage({defaultValue:'other'});
const log = () => console.log(JSON.stringify([a.getStore(),b.getStore()]));
a.run('a1', () => {
  b.run('b1', log);
  b.enterWith('b2');
  log();
  a.enterWith('a2');
});
log();
a.enterWith('before');
const scope = a.withScope('scoped');
b.enterWith('b3');
scope.dispose();
log();
b.run(undefined, () => {
  a.disable();
  log();
});
log();
b.enterWith('pending');
Promise.resolve().then(() => {
  log();
  console.log('complete');
});
b.disable();
log();
