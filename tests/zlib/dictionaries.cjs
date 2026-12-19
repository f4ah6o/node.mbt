'use strict';
const z = require('node:zlib');
const dictionary = Buffer.from('alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu');
const sample = Buffer.concat([dictionary, Buffer.from('alpha beta gamma delta epsilon')]);
const result = [];
for (const [compress, decompress] of [
  ['deflate', 'inflate'], ['deflateRaw', 'inflateRaw'],
  ['brotliCompress', 'brotliDecompress'], ['zstdCompress', 'zstdDecompress'],
]) {
  const dict = new DataView(dictionary.buffer, dictionary.byteOffset, dictionary.byteLength);
  const compressed = z[compress + 'Sync'](sample, { dictionary: dict });
  const plain = z[decompress + 'Sync'](compressed, { dictionary });
  result.push([compress, compressed.length < sample.length, plain.equals(sample)]);
}
for (const opts of [{}, { dictionary: Buffer.from('other') }]) {
  try { z.inflateSync(z.deflateSync(sample, { dictionary }), opts); }
  catch (err) { result.push([err.name, err.code, err.errno, err.message]); }
}
console.log(JSON.stringify(result));
console.log('done');
