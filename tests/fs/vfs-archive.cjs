// Flags: --experimental-vfs
'use strict';
const assert = require('node:assert/strict');
const { ZipBuffer, ZipEntry, createZipArchiveSync } = require('node:zlib');
const vfs = require('node:vfs');
// Record the experimental warning without the process-specific pid.
process.removeAllListeners('warning');
process.noWarnings = true;
process.on('warning', warning => console.log(warning.name, warning.message));
const modified = new Date('2021-08-09T10:11:12Z');
const data = Buffer.from('xyz123'.repeat(40));

async function main() {
  const initial = Buffer.concat([...createZipArchiveSync([
    ZipEntry.createSync('dir/base', data, { modified, mode: 0o640 }),
    ZipEntry.createSync('empty/', Buffer.alloc(0), { modified }),
  ])]);
  const source = new ZipBuffer(initial);
  const provider = new vfs.ZipProvider(source);
  const files = vfs.create(provider, { emitExperimentalWarning: false });
  assert.equal(files.statSync('/dir/base').mtimeMs, modified.getTime());
  assert.equal(files.statSync('/dir').isDirectory(), true);
  assert.equal(files.statSync('/dir/base').mode & 0o777, 0o640);
  assert.throws(() => files.openSync('/dir/base', 'wx'), { code: 'EEXIST' });
  assert.throws(() => files.openSync('/dir/base/sub', 'w'), { code: 'ENOTDIR' });
  const handle = await provider.open('/dir/base', 'r+');
  const previous = files.readFileSync('/dir/base');
  await handle.write(Buffer.from('OK'), 0, 2, 3n);
  handle.truncateSync(6);
  await handle.truncate(9);
  assert.deepEqual(previous, data);
  assert.deepEqual(files.readFileSync('/dir/base'), data);
  assert.equal((await handle.readFile('buffer')).toString('hex'), '78797a4f4b33000000');
  await handle.close();
  assert.equal(files.readFileSync('/dir/base').toString('hex'), '78797a4f4b33000000');
  await files.promises.mkdir('/dir/nested');
  files.writeFileSync('/dir/nested/name', 'first');
  await files.promises.appendFile('/dir/nested/name', '-second');
  await assert.rejects(files.promises.rename('/dir', '/dir/inside'), { code: 'EINVAL' });
  await files.promises.rename('/dir', '/other');
  assert.throws(() => files.rmdirSync('/other'), { code: 'ENOTEMPTY' });
  files.rmdirSync('/empty');
  const members = await files.promises.readdir('/', { withFileTypes: true, recursive: true });
  console.log(members.map(d => [d.parentPath, d.name, d.isFile()].join(':')).join(','));
  const restored = new ZipBuffer(source.toBufferSync());
  assert.equal(restored.get('other/nested/name').contentSync().toString(), 'first-second');
  const overlay = new vfs.ComposableProvider([new vfs.MemoryProvider(), provider]);
  await overlay.appendFile('/other/nested/name', '-third');
  assert.equal(overlay.readFileSync('/other/nested/name', 'utf8'), 'first-second-third');
  assert.equal(files.readFileSync('/other/nested/name', 'utf8'), 'first-second');
  await provider[Symbol.asyncDispose]();
  assert.equal(source.has('other/base'), true);
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
