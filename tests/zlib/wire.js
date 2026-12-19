'use strict';
const fs = require('node:fs');
const z = require('node:zlib');
const sample = Buffer.alloc(128 * 1024 + 17);
let value = 7;
for (let i = 0; i < sample.length; i++) {
  value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
  sample[i] = i % 256 < 96 ? (value >>> 24) : 0x5a;
}
const dictionary = sample.subarray(0, 4096);
for (const [enc, dec] of [
  ['deflate', 'inflate'], ['deflateRaw', 'inflateRaw'], ['gzip', 'gunzip'],
  ['brotliCompress', 'brotliDecompress'], ['zstdCompress', 'zstdDecompress'],
]) {
  for (const withDict of enc === 'gzip' ? [false] : [false, true]) {
    const options = { chunkSize: 4096 };
    if (withDict) options.dictionary = dictionary;
    const name = enc + (withDict ? '-dict' : '');
    if (process.argv[2] === 'encode') {
      const bytes = z[enc + 'Sync'](sample, options);
      fs.writeFileSync(name, bytes);
      console.log(name, bytes.length);
    } else {
      const plain = z[dec + 'Sync'](fs.readFileSync(name), options);
      if (!sample.equals(plain)) throw new Error('mismatch: ' + name);
      console.log(name, plain.length, z.crc32(plain));
    }
  }
}
console.log('done');
