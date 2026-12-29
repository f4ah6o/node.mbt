// Flags: --experimental-vfs
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { ZipFile, ZipEntry, createZipArchiveSync } = require('node:zlib');
const { create, ZipProvider } = require('node:vfs');
process.removeAllListeners('warning');
process.noWarnings = true;
process.on('warning', warning => console.log(warning.name, warning.message));

async function main() {
  using temp = fs.mkdtempDisposableSync('zip-edit-');
  const file = temp.path + '/store.zip';
  const modified = new Date('2023-11-09T08:07:06Z');
  const input = Buffer.concat([...createZipArchiveSync([
    ZipEntry.createSync('folder/doc', Buffer.from('abcd'), { modified, method: 'store' }),
    ZipEntry.createSync('remove', Buffer.from('tmp'), { modified }),
  ])]);
  fs.writeFileSync(file, input);
  {
    using provider = new ZipProvider(ZipFile.openSync(file));
    assert.equal(provider.readonly, true);
    assert.throws(() => provider.openSync('/folder/doc', 'r+'), { code: 'EROFS' });
    await assert.rejects(provider.rename('/remove', '/other'), { code: 'EROFS' });
    assert.deepEqual(fs.readFileSync(file), input);
  }
  {
    const archive = await ZipFile.open(file, { writable: true });
    await using provider = new ZipProvider(archive);
    const view = create(provider, { emitExperimentalWarning: false });
    assert.equal(view.readonly, false);
    const handle = await provider.open('/folder/doc', 'r+');
    await handle.write(Buffer.from('xyz'), 0, 3, 1);
    assert.equal(view.readFileSync('/folder/doc', 'utf8'), 'abcd');
    await handle.close();
    assert.equal(view.readFileSync('/folder/doc', 'utf8'), 'axyz');
    await view.promises.mkdir('/folder/nested');
    await view.promises.writeFile('/folder/nested/two', 'second');
    await view.promises.unlink('/remove');
    await view.promises.rename('/folder', '/moved');
    assert.equal(view.existsSync('/folder'), false);
    const names = view.readdirSync('/moved', { recursive: true });
    console.log(names.join('|'));
  }
  {
    using provider = new ZipProvider(ZipFile.openSync(file, { writable: true }));
    provider.renameSync('/moved/nested/two', '/moved/two');
    provider.rmdirSync('/moved/nested');
    provider.appendFileSync('/moved/two', '-changed');
    provider.unlinkSync('/moved/doc');
  }
  const reopened = ZipFile.openSync(file);
  try {
    assert.deepEqual([...reopened.keys()], ['moved/two']);
    console.log(reopened.getSync('moved/two').contentSync().toString());
  } finally { reopened.closeSync(); }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
