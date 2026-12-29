// Flags: --experimental-vfs
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { create } = require('node:vfs');
const { ZipEntry, ZipFile, ZipBuffer, createZipArchiveSync, zipFiles } = require('node:zlib');
process.removeAllListeners('warning');
process.noWarnings = true;

const opts = { method: 'store', modified: new Date('2024-02-04T06:08:10Z') };
const member = name => ZipEntry.createSync(name, Buffer.from(name), opts);
async function main() {
  const volume = create();
  const bytes = Buffer.concat([...createZipArchiveSync([member('one'), member('two')])]);
  volume.writeFileSync('/archive', bytes);
  const path = volume.mount() + '/archive';
  try {
    const zip = await ZipFile.open(path, { writable: true });
    try {
      // Bound the number of steps even if the wrong iterator is returned.
      const iterator = zip[Symbol.iterator]();
      const [key, promise] = iterator.next().value;
      assert.equal(key, 'one');
      assert.ok(promise instanceof Promise);
      assert.equal(await promise, zip.getSync(key));
      assert.equal(iterator.next().value[0], 'two');
      assert.equal(iterator.next().done, true);
      const names = [];
      for await (const entry of zip) names.push(entry.name);
      assert.deepEqual(names, ['one', 'two']);
      const receiver = {}, seen = [];
      const result = zip.forEach(function(value, name, owner) {
        assert.equal(this, receiver);
        assert.equal(owner, zip);
        assert.ok(value instanceof Promise);
        seen.push(name);
      }, receiver);
      assert.equal(result, undefined);
      assert.deepEqual(seen, names);
      const keys = zip.keys();
      const snapshot = zip.compact();
      const input = Buffer.from('three');
      const third = ZipEntry.createSync('three', input, opts);
      const pending = zip.addEntry(third);
      const old = zip.get('one');
      assert.throws(() => zip.getSync('two'), { code: 'ERR_INVALID_STATE' });
      assert.equal(await pending, third);
      assert.notEqual(await old, zip.getSync('one'));
      assert.deepEqual([...keys], ['one', 'two', 'three']);
      const original = [];
      for await (const chunk of snapshot) original.push(chunk);
      assert.deepEqual([...new ZipBuffer(Buffer.concat(original)).keys()], ['one', 'two']);
      input[0] = 88;
      assert.equal(zip.getSync('three').contentSync().toString(), 'three');
      assert.throws(() => third.contentSync(), { code: 'ERR_ZIP_ENTRY_CORRUPT' });
      assert.equal(await zip.delete('two'), true);
      const parts = [];
      for await (const chunk of zip.compact()) parts.push(chunk);
      assert.deepEqual(Buffer.concat(parts), zip.compactSync());
      console.log('compact', parts.length, [...zip.keys()].join(','));
    } finally {
      await zip.close();
    }
    const next = ZipFile.openSync(path, { writable: true });
    const retained = next.getSync('three');
    try {
      assert.equal(retained.contentSync().toString(), 'three');
      next.addEntrySync(member('four'));
    } finally {
      next.closeSync();
    }
    assert.throws(() => retained.contentSync(), { code: 'ERR_INVALID_STATE' });
    const reopened = new ZipBuffer(fs.readFileSync(path));
    assert.deepEqual([...reopened.keys()], ['one', 'three', 'four']);
    console.log('persisted', reopened.size, reopened.get('four').contentSync().toString());
    const packed = [];
    for await (const part of zipFiles([[path, 'inner.zip']])) packed.push(part);
    const nested = new ZipBuffer(Buffer.concat(packed));
    assert.deepEqual(nested.get('inner.zip').contentSync(), fs.readFileSync(path));
  } finally {
    volume.unmount();
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
