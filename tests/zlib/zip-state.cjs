'use strict';
const assert = require('node:assert/strict');
const { ZipEntry, createZipArchive, createZipArchiveSync } = require('node:zlib');
process.removeAllListeners('warning');
process.noWarnings = true;

const options = { method: 'store', modified: new Date('2024-02-04T06:08:10Z') };
async function collect(source) {
  const chunks = [];
  for await (const chunk of source) chunks.push(chunk);
  return chunks;
}

async function main() {
  const input = Buffer.alloc(65541, 65);
  const entry = ZipEntry.createSync('notes', input, options);
  assert.equal(entry.modified, options.modified);
  options.modified.setUTCMinutes(32);
  const [header, data, ...rest] = entry;
  assert.equal(data, input);
  assert.equal(rest.length, 0);
  const [part] = await collect(entry.rawContentIterator());
  assert.equal(part, input);
  const copy = entry.rawContentSync();
  copy[0] = 97;
  assert.equal(input[0], 65);

  const invalid = ZipEntry.createSync('date', Buffer.of(1), { modified: new Date(NaN) });
  assert.throws(() => [...invalid], { code: 'ERR_INVALID_ARG_VALUE' });
  const wire = Buffer.concat([...createZipArchiveSync([entry])]);
  const [read] = ZipEntry.read(wire);
  assert.equal(read.modified.toISOString(), options.modified.toISOString());
  const chunks = await collect(read.contentIterator());
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].buffer, wire.buffer);
  wire[header.length] ^= 1;
  const corrupt = { code: 'ERR_ZIP_ENTRY_CORRUPT' };
  assert.throws(() => read.contentSync(), corrupt);
  await assert.rejects(read.content({ verify: 0 }), corrupt);
  await assert.rejects(collect(read.contentIterator()), corrupt);
  const raw = read.rawContentSync();
  assert.deepEqual(read.contentSync({ verify: false }), raw);
  assert.deepEqual(await read.content({ verify: false }), raw);
  assert.deepEqual(Buffer.concat(await collect(read.contentIterator({ verify: false }))), raw);
  const limit = { code: 'ERR_ZIP_ENTRY_TOO_LARGE' };
  for (const maxSize of [1, -1, 1.5, '2']) {
    const opts = { maxSize, verify: false };
    assert.throws(() => read.contentSync(opts), limit);
    await assert.rejects(read.content(opts), limit);
    await assert.rejects(collect(read.contentIterator(opts)), limit);
  }

  for (const value of ['text', new Uint16Array([2]), new DataView(new ArrayBuffer(4))]) {
    const entry = ZipEntry.createStream('part', [new Uint8Array(), value], options);
    assert.throws(() => entry.contentIterator(), { code: 'ERR_INVALID_STATE' });
    await assert.rejects(collect(entry), { code: 'ERR_INVALID_ARG_TYPE' });
  }
  const payload = new Uint8Array([7, 9]);
  const streamed = ZipEntry.createStream('ok', [payload], options);
  const result = await collect(streamed);
  assert.equal(result[1], payload);
  assert.equal(streamed.size, payload.length);
  assert.throws(() => streamed.contentIterator(), { code: 'ERR_INVALID_STATE' });

  const order = [];
  function* queued(id) {
    try {
      yield entry;
      yield ZipEntry.createStream('unread', {
        [Symbol.iterator]() { return this; },
        next() { return { done: true }; },
        return() { order.push(id + ':return'); return { done: true }; },
        async [Symbol.asyncDispose]() {
          order.push(id + ':begin');
          await Promise.resolve();
          order.push(id + ':end');
        },
      });
    } finally {
      order.push(id + ':closed');
    }
  }
  const sync = createZipArchiveSync(queued('sync'));
  sync.next();
  sync.return();
  for await (const chunk of createZipArchive(queued('async'))) {
    assert.ok(chunk.length);
    break;
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['sync:return', 'sync:closed', 'async:begin', 'async:end', 'async:closed']);
  console.log(header.length, raw.length, raw[0], order.join(','));
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
