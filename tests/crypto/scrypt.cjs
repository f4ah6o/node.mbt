'use strict';
const { scrypt, scryptSync } = require('node:crypto');
const derive = require('node:util').promisify(scrypt);

function inspect(operation) {
  try {
    const value = operation();
    return ['return', Buffer.isBuffer(value) ? value.toString('hex') : value];
  } catch (error) {
    return ['throw', error.constructor.name, error.code, error.message];
  }
}

(async () => {
  const small = { N: 16, r: 2, p: 1, maxmem: 128 * 1024 };
  console.log('arity', scrypt.length, scryptSync.length);
  for (const opts of [small, { cost: 16, blockSize: 2, parallelization: 1 },
    { ...small, maxmem: 2 ** 43 }, { ...small, p: 0 }, { ...small, maxmem: 0 }]) {
    for (const size of [0, 19]) {
      const backing = Uint8Array.of(0, 65, 0, 66, 0xff, 255);
      const key = new DataView(backing.buffer, 1, 4);
      const salt = new Uint16Array(backing.buffer, 2, 1);
      const result = scryptSync(key, salt, size, opts);
      const promise = derive(key, salt, size, opts);
      backing.fill(0);
      const delayed = await promise;
      console.log(size, result.toString('hex'), delayed.toString('hex'), Buffer.isBuffer(delayed));
    }
  }
  console.log('defaults', (await derive('文字列', 'salt', 7)).toString('hex'));
  for (const option of [
    { N: 3 }, { N: 1 }, { N: 16, maxmem: 512 }, { N: 0xffffffff, p: 2 },
    { N: -1 }, { blockSize: false }, { p: 1.25 }, { parallelization: 2 ** 32 + 1 },
    { maxmem: 2 ** 53 }, { N: 16, cost: 16 }, { blockSize: 1, r: 2 },
    { p: 1, parallelization: 1 },
  ]) {
    console.log(JSON.stringify([inspect(() => scryptSync('a', 'b', 1, option)),
      inspect(() => scrypt('a', 'b', 1, option, () => console.log('unexpected callback')))]));
  }
  const trace = [];
  const opts = new Proxy({ cost: 16, blockSize: 1, p: 2, maxmem: 0 }, {
    get(obj, name) { trace.push(name); return obj[name]; }
  });
  console.log('getters', JSON.stringify(inspect(() => scryptSync('x', 'y', 5, opts))), trace.join(','));
  for (const args of [[false], ['a', undefined], ['', '', -1], ['', '', true], ['', '', 2, null],
    ['', '', 2, { N: 3 }, null], ['', '', 2, { N: false }, null]]) {
    console.log(JSON.stringify(inspect(() => scrypt(...args))));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
