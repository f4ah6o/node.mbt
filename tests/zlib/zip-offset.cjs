'use strict';
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const { ZipBuffer, ZipEntry, createZipArchive, createZipArchiveSync } = require('node:zlib');
process.removeAllListeners('warning');
process.noWarnings = true;

const opts = { modified: new Date('2022-09-10T07:08:09Z'), method: 'store' };
const make = name => ZipEntry.createSync(name, Buffer.from('payload-' + name), opts);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function main() {
  for (const baseOffset of [
    0, 123, 0x7fffffff, 0x80000000, 0xfffffffe,
    0xffffffff, 2 ** 32, 2 ** 41 + 19, Number.MAX_SAFE_INTEGER - 1024,
  ]) {
    const entries = [make('a'), make('b')];
    const config = { baseOffset, comment: 'suffix' };
    const sync = [...createZipArchiveSync(entries, config)];
    const asyncChunks = [];
    for await (const part of createZipArchive(entries, config)) asyncChunks.push(part);
    const bytes = Buffer.concat(sync);
    assert.deepEqual(asyncChunks.map(p => p.length), sync.map(p => p.length));
    assert.deepEqual(Buffer.concat(asyncChunks), bytes);
    const index = sync[4];
    const directory = baseOffset + sync.slice(0, 4).reduce((n, part) => n + part.length, 0);
    assert.equal(index.readUInt32LE(42), Math.min(baseOffset, 0xffffffff));
    if (baseOffset >= 0xffffffff) {
      assert.equal(index.readUInt16LE(6), 45);
      const extra = 46 + index.readUInt16LE(28);
      assert.equal(index.readUInt16LE(extra), 1);
      assert.equal(index.readBigUInt64LE(extra + 4), BigInt(baseOffset));
    }
    if (directory >= 0xffffffff) {
      assert.equal(sync.at(-3).readBigUInt64LE(48), BigInt(directory));
      assert.equal(sync.at(-2).readBigUInt64LE(8), BigInt(directory + sync[4].length + sync[5].length));
    }
    console.log(baseOffset, sync.map(p => p.length).join(','), digest(bytes));
  }
  // Central order need not follow physical order, even with a prefix.
  const prefix = Buffer.from('stub');
  const records = [...createZipArchiveSync([make('x'), make('y')], { baseOffset: prefix.length })];
  [records[4], records[5]] = [records[5], records[4]];
  const wire = Buffer.concat([prefix, ...records]);
  const reversed = new ZipBuffer(wire);
  assert.deepEqual([...reversed.keys()], ['y', 'x']);
  assert.equal(reversed.get('x').contentSync().toString(), 'payload-x');
  assert.equal(reversed.get('y').contentSync().toString(), 'payload-y');
  for (const baseOffset of [-1, 0.2, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => [...createZipArchiveSync([], { baseOffset })], { code: 'ERR_OUT_OF_RANGE' });
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
