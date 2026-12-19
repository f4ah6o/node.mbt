'use strict';
const z = require('node:zlib');
const { Readable, Writable } = require('stream');
const { pipeline } = require('stream/promises');
async function run() {
  const input = Buffer.alloc(65537);
  for (let i = 0; i < input.length; ++i) input[i] = (i * 23) & 255;
  const options = { chunkSize: 512, highWaterMark: 1024 };
  for (const [encode, decode] of [
    ['Deflate', 'Inflate'], ['DeflateRaw', 'InflateRaw'], ['Gzip', 'Gunzip'],
    ['BrotliCompress', 'BrotliDecompress'], ['ZstdCompress', 'ZstdDecompress'],
  ]) {
    const chunks = [];
    const encoder = z['create' + encode](options);
    const decoder = z['create' + decode](options);
    const sink = new Writable({
      highWaterMark: 256,
      write(data, enc, cb) { chunks.push(data); setImmediate(cb); },
    });
    await pipeline(Readable.from([input.subarray(0, 3), input.subarray(3, 8195), input.subarray(8195)]),
      encoder, decoder, sink);
    console.log(JSON.stringify([encode, encoder.bytesWritten, Buffer.concat(chunks).equals(input)]));
  }
}
run().then(() => console.log('done'), err => { throw err; });
