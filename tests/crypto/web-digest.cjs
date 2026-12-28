'use strict';

const { subtle } = require('node:crypto');
const hooks = require('node:async_hooks');
const warnings = [];
process.on('warning', w => warnings.push([w.name, w.message]));

async function observe(label, ...args) {
  try {
    const p = subtle.digest(...args);
    if (args[1] instanceof DataView) args[1].setUint8(0, 0);
    const value = await p;
    console.log(label, value.constructor.name, Buffer.from(value).toString('hex'));
  } catch (e) {
    console.log(label, e.constructor.name, e.name, e.code, e.message);
  }
}

(async () => {
  for (const name of ['SHA-1', 'sha-256', 'SHA3-256', 'sHa3-384', 'SHA3-512',
    'SHA3-224', 'sha256', 'SHAKE128']) {
    const input = Uint8Array.of(33, 95, 6, 7, 204);
    await observe(name, name, new DataView(input.buffer, 1, 3));
  }
  for (const outputLength of [0, 7, 8.9, 184, 512, null, undefined, -1, 2 ** 32, 1n]) {
    await observe(String(outputLength), { name:'cSHAKE128', outputLength }, Uint8Array.of(7));
  }
  await observe('missing', 'SHA-1');
  await observe('symbol', Symbol(), Buffer.alloc(1));
  await observe('bad input', {}, null);
  await observe('shared', 'SHA-256', new Int16Array(new SharedArrayBuffer(8)));
  const names = [];
  const algorithm = new Proxy({ name:'cSHAKE256', outputLength:64 }, {
    get(obj, field) { names.push(String(field)); return obj[field]; }
  });
  await observe('getters', algorithm, Buffer.alloc(0));
  console.log('order', names.join(','));
  const trace = [];
  let id;
  const hook = hooks.createHook({
    init(n, type, trigger, job) {
      if (type !== 'HASHREQUEST') return;
      id = n;
      trace.push([type, trigger === hooks.executionAsyncId(), job.constructor.name, Object.keys(job)]);
    },
    before(n) { if (n === id) trace.push('before'); },
    after(n) { if (n === id) trace.push('after'); },
    destroy(n) { if (n === id) trace.push('destroy'); },
  }).enable();
  try {
    const p = subtle.digest('SHA-256', Buffer.alloc(0)).then(() => trace.push('resolved'));
    trace.push('return');
    queueMicrotask(() => trace.push('microtask'));
    process.nextTick(() => trace.push('tick'));
    await p;
    await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
  } finally { hook.disable(); }
  console.log(JSON.stringify(trace), JSON.stringify(warnings));
})().catch(e => { console.error(e); process.exitCode = 1; });
