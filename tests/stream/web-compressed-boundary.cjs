'use strict';

const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { DecompressionStream } = require('node:stream/web');

async function decode(parts, create, strict) {
  const buffers = [];
  await pipeline(Readable.from(parts),
    create({ rejectGarbageAfterEnd: strict }),
    async input => {
      for await (const bytes of input) buffers.push(bytes);
    });
  return Buffer.concat(buffers).toString();
}

async function web(parts) {
  const output = new Blob(parts).stream().pipeThrough(new DecompressionStream('gzip'));
  return Buffer.concat(await Array.fromAsync(output)).toString();
}

let complete = false;
process.on('exit', () => assert(complete, 'decompression did not settle'));
(async () => {
  const a = zlib.gzipSync('left');
  const b = zlib.gzipSync('right');
  const rejects = { name: 'TypeError', code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END' };
  for (const parts of [[a, b], [Buffer.concat([a, b])]]) {
    for (const create of [zlib.createGunzip, zlib.createUnzip]) {
      assert.equal(await decode(parts, create, false), 'leftright');
      await assert.rejects(decode(parts, create, true), rejects);
    }
    await assert.rejects(web(parts), rejects);
  }
  await assert.rejects(web([a, Buffer.of(0)]), rejects);
  assert.equal(await web([a.subarray(0, 10), a.subarray(10)]), 'left');
  complete = true;
  console.log('compressed stream boundaries checked');
})().catch(error => { console.error(error); process.exitCode = 1; });
