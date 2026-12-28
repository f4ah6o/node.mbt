'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

if (process.argv[2] !== 'child') {
  for (const name of ['internal/fs/utils', 'internal/test/binding']) {
    assert.throws(() => require(name), { code: 'MODULE_NOT_FOUND' });
  }
  const result = spawnSync(process.execPath, ['--expose-internals', __filename, 'child'],
    { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /internal\/test\/binding: These APIs are for internal testing only/);
  process.stdout.write(result.stdout);
} else {
  const { internalBinding } = require('internal/test/binding');
  const { getDirents, getValidatedFd, realpathCacheKey, stringToFlags } = require('internal/fs/utils');
  const { assertEncoding, getOptions, preprocessSymlinkDestination } = require('internal/fs/utils');
  const { validateCpOptions } = require('internal/fs/utils');
  const copy = validateCpOptions(Object.freeze({ force: false }));
  assert.equal(copy.force, false);
  assert.equal(copy.mode, 0);
  assert.equal(validateCpOptions().force, true);
  assert.equal(validateCpOptions().mode, undefined);
  const defaults = Object.freeze({ encoding: 'utf8', flag: 'r' });
  assert.equal(getOptions(undefined, defaults), defaults);
  assert.deepEqual(getOptions('latin1', defaults), { encoding: 'latin1', flag: 'r' });
  assert.throws(() => assertEncoding('buffer'), { code: 'ERR_INVALID_ARG_VALUE' });
  assert.equal(getOptions('buffer').encoding, 'buffer');
  assert.equal(getValidatedFd(-0), 0);
  for (const fd of [null, -1, NaN, 1.25, 2 ** 31]) {
    assert.throws(() => getValidatedFd(fd, 'custom.fd'), error => {
      assert.match(String(error), /\[ERR_\w+\]: .*"custom\.fd"/);
      return true;
    });
  }
  const link = Buffer.from('../target');
  assert.equal(preprocessSymlinkDestination(link, 'dir', 'child/link'), link);
  const { fs: constants } = internalBinding('constants');
  const uv = internalBinding('uv');
  const binding = internalBinding('fs');
  assert.equal(constants, fs.constants);
  assert.equal(uv.errname(uv.UV_ENOENT), 'ENOENT');
  assert.equal(uv.getErrorMessage(uv.UV_ENOENT), uv.getErrorMap().get(uv.UV_ENOENT)[1]);
  assert.equal(stringToFlags('r+'), fs.constants.O_RDWR);
  fs.mkdirSync('tree');
  fs.writeFileSync('tree/item', 'contents');
  fs.symlinkSync('item', 'tree/link');
  const cache = new Map();
  const opts = { [realpathCacheKey]: cache };
  const resolved = fs.realpathSync('tree/link', opts);
  assert.equal(cache.get(process.cwd() + '/tree/link'), resolved);
  assert.equal(cache.get(process.cwd() + '/tree'), process.cwd() + '/tree');
  const list = binding.readdir('tree', 'utf8', true);
  assert.deepEqual(list[0], ['item', 'link']);
  assert.deepEqual(list[1], [constants.UV_DIRENT_FILE, constants.UV_DIRENT_LINK]);
  const unknown = list[1].map(() => constants.UV_DIRENT_UNKNOWN);
  const parent = Buffer.from('tree');
  const names = list[0].map(name => Buffer.from(name));
  getDirents(parent, [names, unknown], (error, entries) => {
    assert.ifError(error);
    for (const entry of entries) {
      assert.deepEqual(entry.parentPath, parent);
      console.log(entry.name.toString(), entry.constructor.name, entry.isFile(), entry.isSymbolicLink());
    }
    console.log('done');
  });
}
