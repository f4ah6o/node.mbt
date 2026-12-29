// Flags: --experimental-vfs
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const promises = require('node:fs/promises');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const { basename } = require('node:path');
const { create, vfsBase } = require('node:vfs');

async function main() {
  const volume = create({ emitExperimentalWarning: false });
  volume.mkdirSync('/src/nested', { recursive: true });
  volume.writeFileSync('/src/item', 'top');
  volume.writeFileSync('/src/nested/item', 'nested');
  volume.symlinkSync('nested', '/src/alias');
  const mount = volume.mount();
  const cwd = mount + '/src';
  const item = cwd + '/item';

  const options = { cwd };
  const expected = ['alias', 'item', 'nested', 'nested/item'];
  assert.deepEqual(fs.globSync('**/*', options).sort(), expected);
  assert.deepEqual((await promisify(fs.glob)('**/*', options)).sort(), expected);
  assert.deepEqual((await Array.fromAsync(promises.glob('**/*', options))).sort(), expected);
  assert.deepEqual(fs.globSync('**/item', { cwd: pathToFileURL(cwd) }).sort(), ['item', 'nested/item']);
  assert.deepEqual(fs.globSync('*/src/nested/*', { cwd: vfsBase() }), [basename(mount) + '/src/nested/item']);
  assert.deepEqual(fs.globSync('*/item', { cwd: mount }), ['src/item']);
  assert.deepEqual(fs.globSync(cwd + '/*'), []);
  const typed = fs.globSync('**/*', { cwd, withFileTypes: true });
  assert(typed.some(entry => entry.name === 'item' && entry.parentPath === cwd + '/nested' && entry.isFile()));
  assert(typed.some(entry => entry.name === 'alias' && entry.isSymbolicLink()));

  const copy = mount + '/out';
  assert.throws(() => fs.cpSync(item, copy), { code: 'ENOTDIR', syscall: 'lstat' });
  await promises.cp(item, copy);
  assert.equal(fs.readFileSync(copy, 'utf8'), 'top');
  await assert.rejects(promises.cp(item, copy, { force: false, errorOnExist: true }),
                       { code: 'ERR_FS_CP_EEXIST', name: 'SystemError' });
  await assert.rejects(promises.cp(cwd, mount + '/dir'), { code: 'ERR_FS_EISDIR' });
  await assert.rejects(promises.cp(cwd, mount + '/dir', { recursive: true }),
                       { code: 'ENOTDIR', syscall: 'mkdir' });
  await promisify(fs.cp)(cwd, mount + '/filtered', {
    recursive: true,
    async filter(from) { return !from.endsWith('/alias'); },
  });
  assert.equal(await promises.readFile(mount + '/filtered/nested/item', 'utf8'), 'nested');

  const fresh = mount + '/fresh';
  const fd = fs.openSync(fresh, 'w+', '600');
  assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600);
  assert.equal(fs.writevSync(fd, [Buffer.from('H'), Buffer.from('i')]), 2);
  // v26's callback vector hooks are absent. These calls must throw before
  // transferring data, leaving the descriptor usable by scalar operations.
  assert.throws(() => fs.readv(fd, [Buffer.alloc(1)], 0, () => {}), TypeError);
  assert.throws(() => fs.writev(fd, [Buffer.from('!')], 0, () => {}), TypeError);
  fs.closeSync(fd);
  assert.equal(await (await fs.openAsBlob(fresh)).text(), 'Hi');
  assert.throws(() => fs.openAsBlob(mount + '/missing'), { code: 'ENOTDIR' });
  assert.throws(() => fs.openAsBlobSync(mount + '/missing'), { code: 'ENOENT' });
  assert.equal(Object.getPrototypeOf(await promises.statfs(fresh)), null);
  assert.equal(Object.getPrototypeOf(fs.statfsSync(fresh)), Object.prototype);
  volume.unmount();
  console.log('done');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
