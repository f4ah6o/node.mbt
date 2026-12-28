'use strict';
const fs = require('node:fs');

// Every call uses a missing leaf, a non-directory parent, the wrong
// destination type or an invalid argument. None may alter the fixture.
fs.writeFileSync('file', 'hello');
fs.writeFileSync('bad', 'hello');
fs.mkdirSync('folder');
const cases = [
  ['rename', ['missing', 'dest']], ['rename', ['file', 'bad/child']],
  ['rename', ['folder', 'file']], ['rename', ['file', 'folder']],
  ['link', ['missing', 'dest']], ['link', ['file', 'bad/child']],
  ['link', ['file', 'file']], ['link', ['folder', 'dest']],
  ['symlink', ['file', 'missing/link']], ['symlink', ['file', 'file']],
  ['symlink', ['folder', 'file', 'dir']],
  ['copyFile', ['missing', 'dest']], ['copyFile', ['file', 'bad/child']],
  ['copyFile', ['folder', 'dest']], ['copyFile', ['file', 'file', fs.constants.COPYFILE_EXCL]],
  ...['rename', 'copyFile', 'symlink', 'link'].flatMap(op => [
    [op, [false, 'bad']], [op, ['file', false]], [op, ['bad\0', 'dest']],
    [op, [Buffer.from('missing'), Buffer.from('bad/name')]]
  ]),
  ...[null, false, '1', 8, -1, 1.25, 0x80000000].map(mode => ['copyFile', ['missing', 'dest', mode]]),
  ...['readFile', 'realpath', 'stat', 'statfs', 'lstat', 'opendir', 'readdir', 'readlink', 'unlink',
      'access', 'rmdir', 'rm', 'truncate', 'open'].flatMap(op => [
    [op, ['missing']], [op, ['bad/child']], [op, ['missing', {}]]
  ]),
  ...['f', false, null, -1, 8, 1.5, 0x80000000].map(mode => ['access', ['missing', mode]]),
  ...['chmod', 'chown', 'lchown', 'utimes', 'lutimes'].flatMap(op => [
    [op, ['missing', 1, 1]], [op, [false, 1, 1]]
  ]),
  ['readFile', ['folder']], ['readdir', ['file']], ['rmdir', ['file']], ['readlink', ['file']],
  ['unlink', ['folder']], ['truncate', ['folder']], ['opendir', ['file']]
];

const clean = value => typeof value === 'string' ? value.replaceAll(process.cwd(), '$cwd') : value;
async function run() {
  for (const mode of ['sync', 'callback', 'promise']) {
    for (const [index, [op, args]] of cases.entries()) {
      let deferred = false;
      try {
        if (mode === 'sync') fs[op + 'Sync'](...args);
        else if (mode === 'promise') {
          deferred = true;
          await fs.promises[op](...args);
        } else await new Promise((resolve, reject) => {
          fs[op](...args, error => error ? reject(error) : resolve());
          deferred = true;
        });
      } catch (error) {
        console.log(JSON.stringify([mode, index, op, deferred, error.name, error.code, error.errno,
          error.syscall, clean(error.path), clean(error.dest), clean(error.message), Object.keys(error)]));
        continue;
      }
      throw new Error('Unexpected success for ' + op + ' case ' + index);
    }
  }
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
