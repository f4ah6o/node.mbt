import z, { gzip, gunzip, crc32 } from 'node:zlib';
import { promisify } from 'node:util';
const jobs = [];
for (const [compress, decompress] of [
  ['deflate', 'inflate'], ['deflateRaw', 'inflateRaw'], ['gzip', 'gunzip'],
  ['brotliCompress', 'brotliDecompress'], ['zstdCompress', 'zstdDecompress'],
]) {
  for (const bytes of [Buffer.alloc(0), Buffer.from('abc'), Buffer.alloc(131071, 65)]) {
    jobs.push((async () => {
      const options = { info: true, chunkSize: 1024 };
      const { buffer, engine } = await promisify(z[compress])(bytes, options);
      const restored = await promisify(z[decompress])(buffer, { chunkSize: 1024 });
      return [compress, engine.bytesWritten, bytes.length === 3 ? buffer.toString('hex') : null,
        bytes.equals(restored), Buffer.isBuffer(restored), crc32(restored)];
    })());
  }
}
console.log(JSON.stringify(await Promise.all(jobs)));
console.log((await promisify(gunzip)(await promisify(gzip)('callback'))).toString());
console.log('done');
