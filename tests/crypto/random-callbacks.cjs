'use strict';

const crypto = require('node:crypto');
const hooks = require('node:async_hooks');
const storage = new hooks.AsyncLocalStorage();
async function run(name, ...args) {
  const events = [];
  let id;
  const hook = hooks.createHook({
    init(i, type, trigger, target) {
      if (type !== 'RANDOMBYTESREQUEST') return;
      id = i;
      events.push([type, target.constructor.name, Object.keys(target), trigger === hooks.executionAsyncId()]);
    },
    before(i) { if (i === id) events.push('before'); },
    after(i) { if (i === id) events.push('after'); },
    destroy(i) { if (i === id) events.push('destroy'); },
  }).enable();
  try {
    await new Promise(resolve => storage.run('fixture', () => {
      const returned = crypto[name](...args, function(error, value) {
        events.push(['callback', arguments.length, error === null, value?.constructor?.name,
          value?.byteLength, this?.constructor?.name, this === hooks.executionAsyncResource(),
          this && Object.keys(this), storage.getStore(), name === 'randomFill' && value === args[0]]);
        setImmediate(() => setImmediate(resolve));
      });
      events.push(['return', typeof returned]);
      queueMicrotask(() => events.push('microtask'));
      process.nextTick(() => events.push('tick'));
    }));
  } finally {
    hook.disable();
  }
  console.log(name, JSON.stringify(events));
}

(async () => {
  await run('randomBytes', 0);
  await run('randomBytes', 64);
  await run('randomFill', Buffer.alloc(0));
  await run('randomFill', new Uint16Array(32), 4);
  await run('randomFill', new DataView(new ArrayBuffer(8)), 8);
  await run('randomInt', 1);
  await run('randomInt', -5, -4);
  const values = await Promise.all(Array.from({length: 1100}, () =>
    new Promise((resolve, reject) => crypto.randomInt(-17, 19,
      (err, value) => err ? reject(err) : resolve(value)))));
  console.log(values.length, values.every(n => Number.isInteger(n) && n >= -17 && n < 19));
})().catch(error => { console.error(error); process.exitCode = 1; });
