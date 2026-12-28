'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { promisify } = require('node:util');

function enumerableKeys(value) {
  const keys = [];
  for (const key in value) keys.push(key);
  return keys;
}
async function run() {
  fs.writeFileSync('item', 'abc');
  const [entry] = fs.readdirSync('.', { withFileTypes: true });
  assert.deepEqual(enumerableKeys(entry), ['name', 'parentPath']);
  assert.equal(entry.isFile(), true);
  for (const bigint of [false, true]) {
    const stats = fs.statSync('item', { bigint });
    const seen = [];
    console.log(JSON.stringify([bigint, enumerableKeys(stats), stats.isFile(),
      stats._checkModeProperty(fs.constants.S_IFREG),
      stats._checkModeProperty(BigInt(fs.constants.S_IFREG))]));
    stats._checkModeProperty = value => { seen.push(value); return value === fs.constants.S_IFDIR; };
    assert.equal(stats.isFile(), false);
    assert.equal(stats.isDirectory(), true);
    assert.deepEqual(seen, [fs.constants.S_IFREG, fs.constants.S_IFDIR]);

    // The filesystem's free space can change between calls. Compare the
    // field names, types and reconstruction using stable synthetic values.
    for (const result of [fs.statfsSync('.', { bigint }),
      await promisify(fs.statfs)('.', { bigint }), await fs.promises.statfs('.', { bigint })]) {
      const values = Object.values(result);
      assert.ok(values.every(n => typeof n === (bigint ? 'bigint' : 'number')));
      const StatFs = result.constructor;
      console.log(JSON.stringify([Object.keys(result), StatFs.length,
        new StatFs(1, 2, 3, 4, 5, 6, 7, 8)]));
    }
  }
  assert.throws(() => fs.statfsSync('.', null), TypeError);
  assert.throws(() => fs.statfs('.', null, () => {}), TypeError);
  await assert.rejects(fs.promises.statfs('.', null), TypeError);

  const handle = await fs.promises.open('item', 'r');
  const FileHandle = handle.constructor;
  assert.ok(FileHandle.isFileHandle(handle));
  assert.ok(!FileHandle.isFileHandle(Object.create(FileHandle.prototype)));
  assert.ok(!FileHandle.isFileHandle(null));
  assert.ok(!FileHandle.isFileHandle(handle.fd));
  const names = ['constructor', 'appendFile', 'chmod', 'chown', 'createReadStream',
    'createWriteStream', 'read', 'readFile', 'readv', 'stat', 'utimes', 'write', 'writeFile', 'writev'];
  console.log(JSON.stringify(names.map(key => [key, handle[key].length])));
  assert.equal((await handle.stat({ bigint: true }, 'extra')).size, 3n);
  const close = handle.close;
  let disposed = 0;
  handle.close = () => { disposed++; return close(); };
  await handle[Symbol.asyncDispose]();
  assert.equal(disposed, 1);
  assert.equal(handle.fd, -1);
  const empty = new FileHandle();
  assert.ok(FileHandle.isFileHandle(empty));
  assert.equal(empty.fd, -1);
  await assert.rejects(empty.readFile(), { code: 'EBADF' });
  await empty.close();
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
