import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ZipBuffer, ZipFile, ZipEntry, zipFiles, crc32 } from 'node:zlib';
process.removeAllListeners('warning');
process.noWarnings = true;

const modified = new Date('2022-04-23T11:22:32Z');
const bytes = Buffer.from('test-0123456789'.repeat(12000));
const opts = { modified, mode: 0o644 };
async function collect(source) {
  const chunks = [];
  for await (const part of source) chunks.push(part);
  return Buffer.concat(chunks);
}
fs.mkdirSync('input');
fs.writeFileSync('input/source', bytes);
for (const name of ['input/source', 'input']) {
  fs.chmodSync(name, name === 'input' ? 0o755 : 0o644);
  fs.utimesSync(name, modified, modified);
}
const wire = await collect(zipFiles([['input', 'files/'], ['input/source', 'files/item']]));
console.log('wire', wire.length, crc32(wire));
fs.writeFileSync('archive.zip', wire);
const disk = await ZipFile.open('archive.zip', { writable: true });
console.log('open', disk.writable, disk.size, [...disk.keys()].join('|'));
const member = await disk.get('files/item');
assert.deepEqual(await member.content(), bytes);
assert.deepEqual(await collect(await disk.stream('files/item')), bytes);
await Promise.all([disk.add('extra', Buffer.of(1, 2, 3), opts), disk.add('empty', Buffer.alloc(0), opts)]);
assert.equal(await disk.delete('empty'), true);
console.log('edit', disk.size, [...disk.keys()].join('|'));
const old = fs.readFileSync('archive.zip');
async function* failing() { yield Buffer.of(4, 5, 6); throw new Error('source failed'); }
const broken = ZipEntry.createStream('broken', failing(), { ...opts, method: 'store' });
await assert.rejects(disk.addEntry(broken), /source failed/);
assert.deepEqual(fs.readFileSync('archive.zip'), old);
const compact = await collect(disk.compact('compact'));
assert.deepEqual(compact, disk.compactSync('compact'));
console.log('compact', compact.length, crc32(compact), new ZipBuffer(compact).comment);
await disk.close();
await assert.rejects(member.content(), { code: 'ERR_INVALID_STATE' });
const again = ZipFile.openSync('archive.zip', { writable: true });
assert.deepEqual(again.getSync('files/item').contentSync(), bytes);
again.addSync('after', Buffer.of(42), opts);
again.deleteSync('extra');
console.log('again', again.size, [...again.keys()].join('|'));
again.closeSync();
const final = fs.readFileSync('archive.zip');
assert.deepEqual(new ZipBuffer(final).get('after').contentSync(), Buffer.of(42));
console.log('final', final.length, crc32(final));
console.log('done');
