'use strict';
// Local archive policy differs from Node's optional link following.
// All links and their targets stay inside the runner's new empty directory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const z = require('node:zlib');
process.removeAllListeners('warning');
process.noWarnings = true;

async function collect(stream) {
  const chunks = [];
  for await (const part of stream) chunks.push(part);
  return Buffer.concat(chunks);
}
async function main() {
  const modified = new Date('2022-06-05T04:03:02Z');
  const bytes = Buffer.from('safe');
  const entry = name => z.ZipEntry.createSync(name, bytes, { modified });
  for (const name of ['/absolute', '../parent', 'a/../b', 'C:/drive', 'a\\b']) {
    assert.throws(() => entry(name), { code: 'ERR_INVALID_ARG_VALUE' });
  }
  const wire = Buffer.concat([...z.createZipArchiveSync([entry('member')])]);
  fs.mkdirSync('input');
  fs.writeFileSync('input/data.zip', wire);
  fs.symlinkSync('input', 'alias', 'dir');
  fs.symlinkSync('data.zip', 'input/link.zip');
  const codes = ['ELOOP', 'ENOTDIR', 'ERR_ZIP_UNSUPPORTED_FEATURE'];
  const denied = error => codes.includes(error.code);
  for (const name of ['input/link.zip', 'alias/data.zip', 'input/../input/data.zip']) {
    assert.throws(() => z.ZipFile.openSync(name, { writable: true }), denied);
    await assert.rejects(z.ZipFile.open(name, { writable: true }), denied);
    await assert.rejects(collect(z.zipFiles([[name, 'copy']])), denied);
  }
  const metadata = new z.ZipBuffer(await collect(z.zipFiles([['input/link.zip', 'copy']],
    { followSymlinks: false }))).get('copy');
  assert.equal(metadata.isSymlink, true);
  assert.equal(metadata.contentSync().toString(), 'data.zip');
  const input = path.resolve('input/data.zip');
  for (let i = 0; i < 64; ++i) {
    const opened = await z.ZipFile.open(input);
    assert.deepEqual(await opened.getSync('member').content(), bytes);
    await opened.close();
    const sync = z.ZipFile.openSync(input);
    sync.closeSync();
  }
  assert.deepEqual(fs.readFileSync(input), wire);
  assert.deepEqual(fs.readdirSync('.').sort(), ['alias', 'input']);
  assert.deepEqual(fs.readdirSync('input').sort(), ['data.zip', 'link.zip']);
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
