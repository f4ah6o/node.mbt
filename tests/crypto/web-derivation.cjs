'use strict';

const { subtle } = require('node:crypto');
const hooks = require('node:async_hooks');
const bytes = () => Uint8Array.of(2, 5, 8, 1, 0, 255);
async function inspect(label, fn) {
  try {
    const r = await fn();
    console.log(label, 'value', r instanceof ArrayBuffer ? Buffer.from(r).toString('hex') : JSON.stringify(r));
  } catch (error) {
    console.log(label, error.constructor.name, error.name, error.code, error.message);
  }
}

(async () => {
  for (const name of ['HKDF', 'PBKDF2']) {
    const input = bytes();
    const key = await subtle.importKey('raw', input.subarray(1, 5), name, false,
      ['deriveBits', 'deriveKey', 'deriveBits']);
    input.fill(0);
    console.log(name, key.type, key.extractable, key.usages.join(','), key.algorithm.name);
    const options = { name, hash:{name:'SHA-256'}, iterations:3, salt:bytes(), info:bytes() };
    const trace = [];
    const hook = hooks.createHook({ init(id, type, trigger, job) {
      if (type === 'PBKDF2REQUEST' || type === 'DERIVEBITSREQUEST')
        trace.push([type, job.constructor.name, trigger === hooks.executionAsyncId()]);
    } }).enable();
    try {
      const p = subtle.deriveBits(options, key, 120);
      options.salt.fill(0);
      options.info.fill(0);
      await inspect('snapshot', () => p);
      for (const length of [null, undefined, -1, 0, 7, 8, 16.8, 32, 2 ** 32, 3n]) {
        await inspect('supports', () => SubtleCrypto.supports('deriveBits', options, length));
        await inspect('derive', () => subtle.deriveBits(options, key, length));
      }
    } finally { hook.disable(); }
    console.log('jobs', JSON.stringify(trace));
    const restricted = await subtle.importKey('raw', bytes(), name, false, ['deriveKey']);
    await inspect('usage', () => subtle.deriveBits(options, restricted, 8));
    await inspect('extractable', () => subtle.importKey('raw', bytes(), name, true, ['deriveKey']));
    await inspect('empty', () => subtle.importKey('raw', bytes(), name, false, []));
    await inspect('bad format', () => subtle.importKey('jwk', {}, name, false, ['deriveBits']));
    const hmac = await subtle.deriveKey(options, key, { name:'HMAC', hash:'SHA-256', length:128 },
      false, ['sign', 'verify']);
    const mac = await subtle.sign('HMAC', hmac, bytes());
    console.log('use', hmac.algorithm.length, await subtle.verify('HMAC', hmac, mac, bytes()));
    const wrong = name === 'HKDF' ? { info: Buffer.alloc(1025) } : { iterations: 2 ** 31 };
    for (const bits of [0, 8])
      await inspect('limits', () => subtle.deriveBits({...options, ...wrong}, key, bits));
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
