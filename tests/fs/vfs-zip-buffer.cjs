// Flags: --experimental-vfs
'use strict';
const assert = require('node:assert/strict');
const { ZipBuffer, ZipEntry, crc32 } = require('node:zlib');
const { ZipProvider } = require('node:vfs');
process.removeAllListeners('warning');
process.noWarnings = true;
process.on('warning', warning => console.log(warning.name, warning.message));
const modified = new Date('2024-01-01T00:00:00Z');
const makeViews = [
  bytes => Buffer.from(bytes.buffer, 2, 4),
  bytes => bytes.subarray(2, 6),
  bytes => new DataView(bytes.buffer, 2, 4),
  bytes => new Uint16Array(bytes.buffer, 2, 2),
];

async function main() {
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  const source = new ZipBuffer(end);
  const provider = new ZipProvider(source);
  for (const make of makeViews) {
    for (const method of ['store', 'deflate']) {
      const backing = Uint8Array.of(0, 0, 1, 2, 3, 4, 0, 0);
      const value = make(backing);
      const opts = { method, modified };
      const stored = source.addSync('name', value, opts);
      const asyncEntry = await ZipEntry.create('async', value, opts);
      assert.equal(stored.method, 0);
      backing[0] = backing[7] = 9;
      const read = await provider.readFile('/name');
      assert.deepEqual(read, Buffer.from([1, 2, 3, 4]));
      read[1] = 90;
      assert.notEqual(stored.contentSync()[1], read[1]);
      console.log(value.constructor.name, method, stored.size, crc32(stored.contentSync()));
      backing[3]++;
      const invalid = { code: 'ERR_ZIP_ENTRY_CORRUPT' };
      assert.throws(() => provider.readFileSync('/name'), invalid);
      await assert.rejects(asyncEntry.content(), invalid);
      backing[3]--;
      assert.deepEqual(stored.contentSync(), Buffer.from([1, 2, 3, 4]));
    }
  }
  const repetitive = Buffer.alloc(256, 42);
  const packed = source.addSync('packed', repetitive, { modified, method: 'deflate' });
  assert.notEqual(packed.method, 0);
  repetitive.fill(0);
  assert.deepEqual(packed.contentSync(), Buffer.alloc(256, 42));
  for (const name of ['', 'dir/']) {
    assert.throws(() => ZipEntry.createSync(name, Buffer.from([7])), error => {
      console.log(String(error));
      return error.code === 'ERR_INVALID_ARG_VALUE';
    });
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
