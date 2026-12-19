const domain = require('node:domain');
const vm = require('node:vm');
const { createHook } = require('node:async_hooks');
const a = domain.create();
const b = domain.create();
const tag = owner => owner === a ? 'a' : owner === b ? 'b' : String(owner);
for (const owner of [a, b]) {
  owner.on('error', function(error) {
    console.log('error', tag(this), error?.message || error,
      tag(error?.domain), error?.domainThrown, tag(process.domain), domain._stack.length);
  });
}
process.on('unhandledRejection', (e, p) => {
  console.log('unhandled', e.message, tag(p.domain), tag(process.domain));
});
const hooks = createHook({ init() {} }).enable();
let rejectInB, rejectOutside;
a.run(() => {
  const original = new Promise((resolve, reject) => { rejectInB = reject; });
  const descriptor = Object.getOwnPropertyDescriptor(original, 'domain');
  console.log('original', tag(original.domain), descriptor.enumerable, descriptor.configurable, descriptor.writable);
  hooks.disable();
  new Promise((resolve, reject) => { rejectOutside = reject; });
  Promise.reject(Error('direct'));
  Promise.reject('string');
  Promise.resolve().then(() => { throw Error('reaction'); });
  vm.runInNewContext('Promise.reject(Error("foreign"))');
  b.run(() => Promise.reject(Error('nested')));
});
b.run(() => rejectInB(Error('delegate')));
rejectOutside(Error('outside'));
setImmediate(() => console.log('after', tag(process.domain), domain._stack.length));
