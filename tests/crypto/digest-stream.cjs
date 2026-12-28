'use strict';

const crypto = require('node:crypto');
const { once } = require('node:events');
const { PassThrough } = require('node:stream');
process.on('warning', warning => console.log(warning.name, warning.code, warning.message));

function observe(name, fn) {
  try {
    const value = fn();
    console.log(name, 'return', Buffer.isBuffer(value) ? value.toString('hex') : value);
  } catch (error) {
    console.log(name, 'throw', error.name, error.code, error.message);
  }
}

async function main() {
  for (const options of [null, true, [], {outputEncoding:'invalid'}, {outputEncoding:3},
    {outputLength:28}, {outputLength:32}, {outputLength: -1}, {outputLength:1.5}])
    observe('hash', () => crypto.hash('sha256', 'abc', options));

  for (const name of ['Dss1', 'dss1', 'DSS1', 'Dss1']) {
    observe('alias', () => crypto.createHash(name).update('abc').digest('hex'));
    observe('hmac', () => crypto.createHmac(name, 'fixture').update('abc').digest('hex'));
  }

  for (const type of ['Hash', 'Hmac']) {
    const factory = crypto['create' + type];
    const args = type === 'Hash' ? ['sha3-256'] : ['sha256', 'fixture'];
    for (const start of [() => factory(...args), () => crypto[type](...args),
      () => new crypto[type](...args)]) {
      const stream = start();
      console.log(type, stream instanceof crypto[type], stream.constructor.name);
      const input = new PassThrough();
      const ended = once(stream, 'end');
      input.pipe(stream).on('data', bytes => {
        console.log('stream', bytes.toString('hex'));
        bytes.fill(0);
        observe('update', () => stream.update('after').constructor.name);
        observe('first', () => stream.digest('hex'));
        observe('second', () => stream.digest('hex'));
      });
      input.write('ab');
      input.end('c');
      await ended;
    }
    const live = factory(...args).update('abc');
    observe('coercion', () => live.digest({ toString() { throw Error('coercion'); } }));
    observe('retry', () => live.digest('unexpected-encoding'));
    observe('update', () => live.update('after').constructor.name);
    observe('odd-hex', () => factory(...args).update('abc', 'hex').digest('hex'));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
