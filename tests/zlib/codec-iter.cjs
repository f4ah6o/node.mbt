// Flags: --experimental-stream-iter
'use strict';
const assert = require('node:assert/strict');
const { crc32 } = require('node:zlib');
process.removeAllListeners('warning');
process.noWarnings = true;
const warnings = [];
process.on('warning', event => warnings.push([event.name, event.message]));
const codec = require('node:zlib/iter');
assert.equal(codec, require('zlib/iter'));
const source = Buffer.from('hello-日本語\0'.repeat(10000));
function* batches(data) {
  yield [data.subarray(0, 17), data.subarray(17, 920)];
  yield [data.subarray(920)];
}
function summarize(parts) {
  const bytes = Buffer.concat(parts.flat());
  return [bytes.length, crc32(bytes), parts.map(batch => batch.map(b => b.length))];
}
async function collect(op, data, signal) {
  async function* inputs() { yield* batches(data); }
  const parts = [];
  for await (const batch of op.transform(inputs(), { signal })) parts.push(batch);
  return parts;
}
async function main() {
  const { signal } = new AbortController();
  console.log('exports', Object.keys(codec).join('|'));
  for (const format of ['Gzip', 'Deflate', 'Brotli', 'Zstd']) {
    const options = { chunkSize: 8192 };
    const compress = codec['compress' + format](options);
    const compressSync = codec['compress' + format + 'Sync'](options);
    assert.equal(Object.getPrototypeOf(compress), null);
    const raw = await collect(compress, source, signal);
    const encoded = Buffer.concat(raw.flat());
    const sync = [...compressSync.transform([...batches(source), null])];
    assert.deepEqual(Buffer.concat(sync.flat()), encoded);
    const expanded = await collect(codec['decompress' + format](options), encoded, signal);
    assert.deepEqual(Buffer.concat(expanded.flat()), source);
    const syncExpand = codec['decompress' + format + 'Sync'](options);
    const back = [...syncExpand.transform([[encoded], null])];
    assert.deepEqual(Buffer.concat(back.flat()), source);
    console.log(format, JSON.stringify([summarize(raw), summarize(sync), summarize(expanded), summarize(back)]));
  }
  const failure = new Error('read failure');
  async function* failing() { yield [source]; throw failure; }
  await assert.rejects(async () => {
    for await (const parts of codec.compressGzip().transform(failing(), { signal })) {
      assert.ok(parts.length);
    }
  }, e => e === failure);
  let released = false;
  async function* short() {
    try { yield [source]; yield [source]; }
    finally { released = true; }
  }
  const active = codec.compressGzip().transform(short(), { signal });
  await active.next();
  await active.return();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(released, true);
  assert.equal(warnings.length, 1);
  console.log('warnings', JSON.stringify(warnings));
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
