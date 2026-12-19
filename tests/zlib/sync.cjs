'use strict';
const z = require('node:zlib');
const { Transform } = require('node:stream');
const checks = [];
for (const [compress, decompress] of [
  ['deflate', 'inflate'], ['deflateRaw', 'inflateRaw'], ['gzip', 'gunzip'],
  ['brotliCompress', 'brotliDecompress'], ['zstdCompress', 'zstdDecompress'],
]) {
  for (const sample of ['', 'abc', '日本語\0\x01']) {
    const { buffer, engine } = z[compress + 'Sync'](sample, { info: true, chunkSize: 64 });
    const result = z[decompress + 'Sync'](new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength));
    const Constructor = z[compress[0].toUpperCase() + compress.slice(1)];
    checks.push([compress, Buffer.isBuffer(buffer), buffer.toString('hex'),
      engine.bytesWritten, engine instanceof Constructor, engine instanceof Transform,
      result.toString() === sample]);
  }
  const bytes = Buffer.alloc(8194, 0x5a);
  const data = new Uint16Array(bytes.buffer, bytes.byteOffset + 2, 4096);
  const compressed = z[compress + 'Sync'](data, { chunkSize: 64 });
  const result = z[decompress + 'Sync'](compressed, { chunkSize: 64 });
  checks.push([compress, result.length, result.equals(bytes.subarray(2))]);
}
const members = Buffer.concat([z.gzipSync('one'), z.gzipSync('two'), Buffer.alloc(4)]);
for (const method of ['gunzipSync', 'unzipSync']) {
  const { buffer, engine } = z[method](members, { info: true });
  checks.push([method, engine.bytesWritten, buffer.toString()]);
}
checks.push(z.unzipSync(z.deflateSync('deflate')).toString());
for (const method of ['crc32', 'crc32c']) {
  const view = new Uint8Array([0, 49, 50, 51, 52, 9]).subarray(1, 5);
  checks.push([method, z[method]('123456789'), z[method]('56789', z[method](view)),
    z[method](new DataView(view.buffer, 2, 2)), z[method]('', 0xffffffff)]);
}
checks.push(z.Z_SYNC_FLUSH, z.constants.ZSTD_e_end, z.constants.BROTLI_PARAM_QUALITY,
  z.codes.Z_DATA_ERROR, z.codes[-3], z === require('zlib'));
console.log(JSON.stringify(checks));
console.log('done');
