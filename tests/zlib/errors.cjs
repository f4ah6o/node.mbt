'use strict';
const z = require('zlib');
const wire = z.gzipSync('compress me');
const short = wire.subarray(0, -4);
const junk = Buffer.concat([z.deflateSync('ok'), Buffer.from('junk')]);
const result = [];
for (const operation of [
  () => z.gunzipSync('bad'),
  () => z.gunzipSync(short),
  () => z.inflateSync(junk, { rejectGarbageAfterEnd: true }),
  () => z.brotliDecompressSync(Buffer.from([255, 0, 0, 0])),
  () => z.zstdDecompressSync('bad'),
  () => z.gunzipSync(wire, { maxOutputLength: 2 }),
  () => z.gzipSync({}, {}),
  () => z.gzipSync('abc', { level: -2 }),
  () => z.gzipSync('abc', { windowBits: 8 }),
  () => z.gzipSync('abc', { chunkSize: 63 }),
  () => z.deflateRawSync('abc', { strategy: 5 }),
  () => z.crc32('abc', -1),
  () => z.crc32c(new ArrayBuffer(5)),
  () => z.brotliCompressSync('abc', { params: { bad: 42 } }),
  () => z.zstdCompressSync('abc', { pledgedSrcSize: 4 }),
]) {
  try { operation(); result.push('unexpected success'); }
  catch (e) { result.push([e.name, e.code, e.errno]); }
}
result.push(z.gunzipSync(short, { finishFlush: z.Z_SYNC_FLUSH }).toString());
let sync = true;
let calls = 0;
const fail = (method, data, options = {}) => new Promise((resolve, reject) =>
  z[method](data, options, err => {
    calls++;
    if (!err || sync) return reject(new Error('expected asynchronous error'));
    resolve([err.name, err.code, err.errno]);
  }));
Promise.all([fail('gunzip', 'bad'), fail('inflate', 'bad'), fail('gunzip', short),
  fail('gunzip', wire, { maxOutputLength: 1 })]).then(values => setImmediate(() => {
  console.log(JSON.stringify([result, values, calls]));
  console.log('done');
}), err => { throw err; });
sync = false;
