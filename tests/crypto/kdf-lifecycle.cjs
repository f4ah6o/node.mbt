'use strict';

const crypto = require('node:crypto');
const hooks = require('node:async_hooks');
const storage = new hooks.AsyncLocalStorage();

async function run(kind, args) {
  const trace = [];
  let id;
  const hook = hooks.createHook({
    init(i, type, trigger, resource) {
      if (!['PBKDF2REQUEST', 'DERIVEBITSREQUEST', 'SCRYPTREQUEST'].includes(type)) return;
      id = i;
      trace.push(['init', type, trigger === hooks.executionAsyncId(),
        resource.constructor.name, Object.keys(resource)]);
    },
    before(i) { if (id === i) trace.push('before'); },
    after(i) { if (id === i) trace.push('after'); },
    destroy(i) { if (id === i) trace.push('destroy'); },
  }).enable();
  try {
    await new Promise(resolve => storage.run('fixture', () => {
      const result = crypto[kind](...args, function(error, value) {
        trace.push(['callback', arguments.length, error?.message, value?.constructor.name,
          this.constructor.name, Object.keys(this), storage.getStore(),
          hooks.executionAsyncResource() === this, hooks.executionAsyncId() === id]);
        setImmediate(() => setImmediate(resolve));
      });
      trace.push(['return', result === undefined]);
      process.nextTick(() => trace.push('tick'));
      queueMicrotask(() => trace.push('microtask'));
    }));
  } finally {
    hook.disable();
  }
  console.log(JSON.stringify([kind, trace]));
}

(async () => {
  for (const size of [8, 0]) {
    await run('pbkdf2', ['input', 'salt', 9, size, 'sha256']);
    await run('hkdf', ['sha256', 'input', 'salt', '', size]);
    await run('scrypt', ['input', 'salt', size, { N: 16, r: 1, p: 1 }]);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
