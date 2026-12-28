'use strict';

// Compare observable Web IDL conversions, including iteration that stops
// before an invalid usage can cause the algorithm getter to run.
const { subtle } = require('node:crypto');
const keyData = new Uint8Array(16);

async function trial(op, name, usages = null) {
  const events = [];
  const algorithm = {
    get name() { events.push('name'); return name; },
    get length() { events.push('length'); return 128; },
    get hash() { events.push('hash'); return 'SHA-256'; },
  };
  const fallback = name === 'HMAC' ? 'sign' : name === 'HKDF' ? 'deriveBits' : 'encrypt';
  const input = {
    get [Symbol.iterator]() {
      events.push('iterator');
      return function*() {
        for (const value of usages ?? [fallback]) {
          events.push('step');
          yield value;
        }
        events.push('done');
      };
    },
  };
  let result;
  try {
    const key = op === 'generateKey' ? await subtle.generateKey(algorithm, false, input) :
      op === 'importKey' ? await subtle.importKey('raw', keyData, algorithm, false, input) :
      subtle.constructor.supports('generateKey', algorithm);
    result = key?.type ?? key;
  } catch (e) {
    result = [e.name, e.code, e.message];
  }
  console.log(JSON.stringify([op, name, events, result]));
}

(async () => {
  for (const op of ['generateKey', 'importKey', 'supports']) {
    for (const name of ['HMAC', 'AES-GCM', 'unknown', 'HKDF']) await trial(op, name);
    if (op === 'supports') continue;
    for (const values of [['invalid', 'encrypt'], [Symbol(), 'encrypt'], ['encrypt', 'encrypt']])
      await trial(op, 'AES-GCM', values);
    for (let i = 0; i < subtle[op].length; i++) {
      try { await subtle[op](...Array(i)); }
      catch (e) { console.log(op, i, e.name, e.code, e.message); }
    }
  }
})().catch(e => { console.error(e.name, e.code); process.exitCode = 1; });
