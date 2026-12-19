'use strict';
// Compare wire bytes as well as both paths for reading a parsed entry.
const assert = require('node:assert/strict');
const zip = require('node:zlib');
const { ZipEntry, ZipBuffer, crc32 } = zip;
const warnings = [];
process.removeAllListeners('warning');
process.noWarnings = true;
process.on('warning', e => warnings.push([e.name, e.message]));

const modified = new Date('2020-02-03T04:05:07Z');
const data = Buffer.from('日本語-abc\0'.repeat(128));
async function collect(source) {
  const chunks = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}
async function check(entry, expected) {
  assert.deepEqual(entry.contentSync(), expected);
  assert.deepEqual(await entry.content(), expected);
  assert.deepEqual(await collect(entry.contentIterator()), expected);
  assert.deepEqual(await collect(entry.rawContentIterator()), entry.rawContentSync());
  const raw = await entry.rawContent();
  assert.equal(raw.length, entry.compressedSize);
  console.log('entry', entry.name, entry.method, entry.size, entry.compressedSize, entry.flags,
    entry.crc32, crc32(raw), entry.modified.toISOString(), entry.mode, entry.comment,
    entry.isFile, entry.isDirectory, entry.isSymlink);
}
async function main() {
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(warnings.length, 0);
  const max = zip.getMaxZipContentSize();
  zip.setMaxZipContentSize(data.length - 1);
  const limited = ZipEntry.createSync('limited', data, { modified });
  assert.throws(() => limited.contentSync(), { code: 'ERR_ZIP_ENTRY_TOO_LARGE' });
  assert.deepEqual(await limited.content({ maxSize: data.length }), data);
  zip.setMaxZipContentSize(max);
  console.log('bound', max);
  const opts = { modified, mode: 0o640, comment: '注記' };
  const members = [ZipEntry.createSync('dir/', Buffer.alloc(0), { modified })];
  for (const method of ['store', 'deflate', 'zstd']) {
    const name = 'dir/' + method + '音';
    const options = { ...opts, method };
    const entry = await ZipEntry.create(name, data, options);
    const sync = ZipEntry.createSync(name, data, options);
    assert.deepEqual(Buffer.concat([...entry]), Buffer.concat([...sync]));
    members.push(entry);
    async function* source() { yield data.subarray(0, 59); yield data.subarray(59); }
    const stream = ZipEntry.createStream(name, source(), options);
    const wire = await collect(zip.createZipArchive([stream], 'stream'));
    console.log('stream', method, wire.length, crc32(wire), stream.crc32, stream.compressedSize);
    await check(new ZipBuffer(wire).get(name), data);
  }
  // Only archive metadata. The target is never looked up on disk.
  members.push(ZipEntry.createSymlink('shortcut', 'dir/store音', { modified }));
  const wire = Buffer.concat([...zip.createZipArchiveSync(members, { comment: '記録' })]);
  assert.deepEqual(await collect(zip.createZipArchive(members, '記録')), wire);
  console.log('archive', wire.length, crc32(wire));
  const archive = new ZipBuffer(wire);
  console.log('list', archive.size, archive.comment, [...archive.keys()].join('|'));
  for (const entry of ZipEntry.read(wire)) {
    await check(entry, entry.isDirectory ? Buffer.alloc(0) :
      entry.isSymlink ? Buffer.from('dir/store音') : data);
  }
  archive.delete('dir/store音');
  archive.addSync('empty', Buffer.alloc(0), { modified });
  await archive.add('replacement', Buffer.of(0, 127, 255), { modified });
  const encoded = archive.toBufferSync();
  assert.deepEqual(await archive.toBuffer(), encoded);
  console.log('edited', encoded.length, crc32(encoded), new ZipBuffer(encoded).comment);
  assert.equal(warnings.length, 1);
  console.log('warnings', JSON.stringify(warnings));
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
