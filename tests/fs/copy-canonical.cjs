'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

fs.mkdirSync('templates');
fs.mkdirSync('actual/sub', { recursive: true });
fs.writeFileSync('actual/file', 'resolved');
fs.writeFileSync('file', 'lexical');
fs.symlinkSync('actual/sub', 'alias');
fs.symlinkSync('../alias/../file', 'templates/through');
fs.symlinkSync('../alias/absent/../leaf', 'templates/suffix');
fs.symlinkSync('../alias/', 'templates/directory');
fs.symlinkSync('../alias/missing/', 'templates/missing');
fs.symlinkSync(path.resolve('alias') + '/../file', 'templates/absolute');

async function check(api, mode) {
  if (mode === 'merge') fs.mkdirSync('copy');
  const options = { recursive: true };
  if (mode === 'filter') options.filter = () => true;
  if (mode === 'verbatim') options.verbatimSymlinks = true;
  if (api === 'sync') fs.cpSync('templates', 'copy', options);
  else if (api === 'promise') await fs.promises.cp('templates', 'copy', options);
  else await new Promise((resolve, reject) => {
    fs.cp('templates', 'copy', options, error => error ? reject(error) : resolve());
  });
  const native = api === 'sync' && (mode === 'merge' || mode === 'new');
  const fresh = api !== 'sync' && mode === 'new';
  const targets = {
    through: path.resolve(native ? 'actual/file' : 'file'),
    suffix: path.resolve(native ? 'actual/sub/leaf' : 'alias/leaf'),
    directory: path.resolve(native ? 'actual/sub' : 'alias') + (fresh ? '/' : ''),
    missing: path.resolve(native ? 'actual/sub/missing' : 'alias/missing') + (native || fresh ? '/' : ''),
    absolute: native ? path.resolve('actual/file') : fs.readlinkSync('templates/absolute'),
  };
  for (const [name, expected] of Object.entries(targets)) {
    const actual = fs.readlinkSync('copy/' + name);
    assert.equal(actual, mode === 'verbatim' ? fs.readlinkSync('templates/' + name) : expected);
  }
  const value = fs.readFileSync('copy/through', 'utf8');
  assert.equal(value, native || mode === 'verbatim' ? 'resolved' : 'lexical');
  console.log(api, mode, value);
  fs.rmSync('copy', { recursive: true });
}

(async () => {
  for (const api of ['sync', 'callback', 'promise']) {
    for (const mode of ['new', 'merge', 'filter', 'verbatim']) await check(api, mode);
  }
  fs.unlinkSync('templates/absolute');

  // Copying the link must check ancestry using the supplied names before
  // canonicalizing the target. A rejected copy leaves both links intact.
  fs.mkdirSync('guard-source');
  fs.mkdirSync('guard-target');
  fs.mkdirSync('actual/sub/leaf');
  const alias = path.resolve('alias');
  for (const [from, to, code] of [
    [alias, alias, 'ERR_FS_CP_EINVAL'],
    [alias, alias + '/leaf', 'ERR_FS_CP_EINVAL'],
    [alias + '/leaf', alias, 'ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY'],
  ]) {
    fs.symlinkSync(from, 'guard-source/link');
    fs.symlinkSync(to, 'guard-target/link');
    assert.throws(() => fs.cpSync('guard-source', 'guard-target', { recursive: true }), { code });
    assert.equal(fs.readlinkSync('guard-target/link'), to);
    assert.equal(fs.readlinkSync('guard-source/link'), from);
    fs.unlinkSync('guard-target/link');
    fs.unlinkSync('guard-source/link');
  }
  console.log('done');
})().catch(error => { console.error(error); process.exitCode = 1; });
