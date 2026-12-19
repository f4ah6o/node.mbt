'use strict';
// The only filesystem paths used here are constants in the runner's scratch
// directory. Member names never become paths, even for the Python exchange.
const { createZipArchive, createZipArchiveSync, ZipEntry, ZipFile, ZipBuffer } = require('node:zlib');
const fs = require('node:fs');
const assert = require('node:assert/strict');
process.removeAllListeners('warning');
process.noWarnings = true;

const modified = new Date('2021-11-12T03:04:06Z');
const payloads = new Map([
  ['data/start', Buffer.from([0, 1, 127, 128, 255])],
  ['data/資料.txt', Buffer.from('ab-cd\n'.repeat(24000))],
  ['empty', Buffer.alloc(0)],
]);
async function collect(parts) {
  const chunks = [];
  for await (const part of parts) chunks.push(part);
  return Buffer.concat(chunks);
}
async function read(filename) {
  const mem = new ZipBuffer(fs.readFileSync(filename));
  const disk = await ZipFile.open(filename);
  try {
    for (const index of [mem, disk]) {
      assert.equal(index.comment, 'wire');
      assert.deepEqual([...index.keys()], [...payloads.keys()]);
      for (const [key, value] of payloads) {
        const member = await index.get(key);
        assert.deepEqual(member.contentSync(), value);
        assert.deepEqual(await member.content(), value);
        assert.deepEqual(await collect(member.contentIterator()), value);
      }
    }
  } finally { await disk.close(); }
  console.log('read', filename, mem.size);
}
async function main() {
  if (process.argv[2] === 'exchange') {
    await read('plain.zip');
    await read('descriptor.zip');
    await read('wide-local.zip');
    await read('wide-stream.zip');
    const entries = [];
    const streams = [];
    for (const [key, value] of payloads) {
      const options = { method: value.length > 1000 ? 'deflate' : 'store', modified };
      entries.push(ZipEntry.createSync(key, value, options));
      async function* input() {
        for (let i = 0; i < value.length; i += 8192) yield value.subarray(i, i + 8192);
      }
      streams.push(ZipEntry.createStream(key, input(), options));
    }
    fs.writeFileSync('buffer.zip', Buffer.concat([...createZipArchiveSync(entries, 'wire')]));
    fs.writeFileSync('stream.zip', await collect(createZipArchive(streams, 'wire')));
  } else {
    await read('buffer.zip');
    await read('stream.zip');
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
