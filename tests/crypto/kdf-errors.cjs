'use strict';

const crypto = require('node:crypto');
const errorDetails = error => [error.name, error.code, error.message];
const describe = value => [value.constructor.name, value.byteLength];

async function compare(kind, args) {
  let sync;
  try { sync = ['return', ...describe(crypto[kind + 'Sync'](...args))]; }
  catch (e) { sync = ['throw', ...errorDetails(e)]; }
  const async = await new Promise(resolve => {
    let returned = false;
    try {
      crypto[kind](...args, function(error, value) {
        resolve(['callback', returned, arguments.length, this.constructor.name,
          error ? errorDetails(error) : describe(value)]);
      });
      returned = true;
    } catch (e) { resolve(['throw', ...errorDetails(e)]); }
  });
  console.log(JSON.stringify([kind, sync, async]));
}

async function main() {
  const pb = ['input', 'salt', 1, 15, 'sha256'];
  const hk = ['sha256', 'input', 'salt', 'info', 15];
  for (const [kind, valid] of [['pbkdf2', pb], ['hkdf', hk]]) {
    for (const [index, values] of [[null, 1n, [], false, Symbol('x'), {}],
      [undefined, new Date(0), [], false], [undefined, NaN, -1, -0, 2.5],
      [null, -1, Infinity, 0, 1.25], [1n, {}, true, -0, 0]].entries()) {
      for (const value of values) {
        const args = valid.slice();
        args[index] = value;
        await compare(kind, args);
      }
    }
    for (const callback of [undefined, {}, false, 'bad']) {
      try { crypto[kind](...valid, callback); }
      catch (e) { console.log(JSON.stringify([kind, 'callback', errorDetails(e)])); }
    }
  }
  for (const name of ['sha256', 'sha256\0x', 'sha512', 'RSA-SHA256', 'no-such-hash',
    'null', 'shake128', 'shake256', 'blake2b512', 'SHA3-384']) {
    await compare('pbkdf2', ['input', 'salt', 1, 9, name]);
    await compare('hkdf', [name, 'input', 'salt', 'info', 9]);
  }
  for (const value of [-0, 0, 2 ** 31, 2 ** 40]) {
    await compare('pbkdf2', ['input', 'salt', value, 1, 'sha256']);
    await compare('pbkdf2', ['input', 'salt', 1, value, 'sha256']);
  }
  for (const value of [0, 8160, 8161, 2 ** 53])
    await compare('hkdf', ['sha256', 'input', '', '', value]);

  const bytes = new Uint8Array(2050);
  for (const info of [bytes.subarray(1, 2049), new DataView(bytes.buffer, 1, 2048)]) {
    for (const key of ['buffer', 'byteLength', 'byteOffset'])
      Object.defineProperty(info, key, {get() { throw Error('shadowed ' + key); }});
    await compare('hkdf', ['sha256', 'input', 'salt', info, 1]);
  }
  await compare('hkdf', ['sha256', 'input', 'salt', '雪'.repeat(342), 1]);
  await compare('hkdf', ['bad', 'input', 'salt', Buffer.alloc(1025), 1]);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
