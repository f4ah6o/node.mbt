'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { ZipBuffer, ZipFile, ZipEntry, createZipArchiveSync } = require('node:zlib');
process.removeAllListeners('warning');
process.noWarnings = true;

// Add an extensible sector and a locator to an ordinary single-member ZIP.
// The directory and locator offsets exclude the self-extracting prefix.
const entry = ZipEntry.createSync('x', Buffer.from('content'), {
  method: 'store', modified: new Date('2020-02-03T09:00:00Z'),
});
const original = Buffer.concat([...createZipArchiveSync([entry])]);
const footer = original.subarray(original.length - 22);
const start = footer.readUInt32LE(16);
function trailer(padding, prefix, optional = false, disks = 1) {
  const record = Buffer.alloc(56 + padding);
  record.writeUInt32LE(0x06064b50, 0);
  record.writeBigUInt64LE(BigInt(record.length - 12), 4);
  record.writeUInt16LE(45, 12);
  record.writeUInt16LE(45, 14);
  record.writeBigUInt64LE(1n, 24);
  record.writeBigUInt64LE(1n, 32);
  record.writeBigUInt64LE(BigInt(footer.readUInt32LE(12)), 40);
  record.writeBigUInt64LE(BigInt(start), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50);
  locator.writeBigUInt64LE(BigInt(original.length - 22), 8);
  locator.writeUInt32LE(disks, 16);
  const end = Buffer.from(footer);
  if (!optional) end.writeUInt32LE(0xffffffff, 16);
  return Buffer.concat([Buffer.alloc(prefix), original.subarray(0, -22), record, locator, end]);
}

function foreign(offset, full) {
  const field = Buffer.alloc(full ? 32 : 12);
  field.writeUInt16LE(1);
  field.writeUInt16LE(field.length - 4, 2);
  if (full) {
    field.writeBigUInt64LE(7n, 4);
    field.writeBigUInt64LE(7n, 12);
  }
  field.writeBigUInt64LE(offset, full ? 20 : 4);
  const at = start + 46 + original.readUInt16LE(start + 28);
  const bytes = Buffer.concat([original.subarray(0, at), field, original.subarray(at)]);
  bytes.writeUInt32LE(0xffffffff, start + 42);
  bytes.writeUInt16LE(original.readUInt16LE(start + 30) + field.length, start + 30);
  bytes.writeUInt32LE(footer.readUInt32LE(12) + field.length, bytes.length - 10);
  return bytes;
}

function check(member) {
  assert.equal(member.name, 'x');
  assert.equal(member.contentSync().toString(), 'content');
}
async function main() {
  const path = 'archive.zip';
  const relocated = trailer(9, 27, true);
  // The locator is advisory. Recover the record that ends at the locator
  // and derive the directory position from its physical position.
  relocated.writeBigUInt64LE(4096n, relocated.length - 34);
  for (const bytes of [
    relocated, trailer(0, 0, true), trailer(20, 12), trailer(72000, 0),
    foreign(0n, false), foreign(0n, true),
  ]) {
    check(new ZipBuffer(bytes).get('x'));
    check([...ZipEntry.read(bytes)][0]);
    fs.writeFileSync(path, bytes);
    const reader = await ZipFile.open(path);
    try { check(await reader.get('x')); } finally { await reader.close(); }
    const direct = ZipFile.openSync(path);
    try { check(direct.getSync('x')); } finally { direct.closeSync(); }
    console.log('read', bytes.length);
  }
  for (const [bytes, code] of [
    [trailer(8, 0, true, 2), 'ERR_ZIP_UNSUPPORTED_FEATURE'],
    [foreign(2n ** 53n, true), 'ERR_ZIP_INVALID_ARCHIVE'],
  ]) {
    assert.throws(() => [...ZipEntry.read(bytes)], { code });
    fs.writeFileSync(path, bytes);
    assert.throws(() => ZipFile.openSync(path), { code });
    await assert.rejects(ZipFile.open(path), { code });
    console.log('rejected', code);
  }

  const badHeader = Buffer.from(original);
  badHeader[0] = 0;
  fs.writeFileSync(path, badHeader);
  const reader = ZipFile.openSync(path);
  try {
    const item = reader.getSync('x');
    assert.equal(item.modified.getTime(), entry.modified.getTime());
    assert.throws(() => item.contentSync(), { code: 'ERR_ZIP_INVALID_ARCHIVE' });
    await assert.rejects(item.content(), { code: 'ERR_ZIP_INVALID_ARCHIVE' });
  } finally { reader.closeSync(); }

  for (const [flag, size, code] of [
    [1, 7, 'ERR_ZIP_UNSUPPORTED_FEATURE'],
    [0, 9, 'ERR_ZIP_ENTRY_CORRUPT'],
    [0, 2, 'ERR_ZIP_ENTRY_CORRUPT'],
  ]) {
    const bytes = Buffer.from(original);
    bytes.writeUInt16LE(bytes.readUInt16LE(6) | flag, 6);
    bytes.writeUInt16LE(bytes.readUInt16LE(start + 8) | flag, start + 8);
    bytes.writeUInt32LE(size, 22);
    bytes.writeUInt32LE(size, start + 24);
    const item = new ZipBuffer(bytes).get('x');
    assert.equal(item.size, size);
    assert.equal(item.rawContentSync().length, 7);
    assert.throws(() => item.contentSync(), { code });
    await assert.rejects(item.content(), { code });
    let observed = 0;
    await assert.rejects(async () => {
      for await (const part of item.contentIterator({ verify: false })) observed += part.length;
    }, { code });
    assert.equal(observed, size > 7 ? 7 : 0);
    console.log('guard', size, code);
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
