// Flags: --experimental-vfs
'use strict';
const assert = require('node:assert/strict');
const vfs = require('node:vfs');
const store = vfs.create({ emitExperimentalWarning: false });
const isolated = vfs.create({ emitExperimentalWarning: false });
const text = file => store.readFileSync(file, 'utf8');
function fails(op, code, syscall) {
  assert.throws(op, err => {
    assert.equal(err.code, code);
    assert.equal(err.syscall, syscall);
    console.log([err.name, err.code, err.errno, err.path ?? '-', err.syscall].join('/'));
    return true;
  });
}
async function main() {
  assert.equal(store.mkdirSync('/box/deep', { recursive: true }), '/box');
  store.writeFileSync('/box/shared', 'abc');
  fails(() => store.statSync('/box/'), 'ENOENT', 'stat');
  fails(() => store.readdirSync('relative'), 'ENOENT', 'scandir');
  fails(() => store.writeFileSync('/box/shared/sub/file', 'x'), 'ENOTDIR', 'open');
  store.symlinkSync('../shared', '/box/deep/view');
  store.linkSync('/box/deep/view', '/alias');
  assert.equal(store.statSync('/alias', { bigint: true }).nlink, 2n);
  assert.equal(store.realpathSync('/box/deep/view'), '/box/shared');
  assert.equal(isolated.existsSync('/alias'), false);
  const reader = store.openSync('/box/shared', 'r+');
  const append = await store.promises.open('/alias', 'a+');
  const piece = Buffer.alloc(2);
  assert.equal(store.readSync(reader, piece, 0, 2, null), 2);
  assert.equal(piece.toString(), 'ab');
  store.writeSync(append, Buffer.from('DEF'), 0, 3, 0n);
  assert.equal(store.fstatSync(reader).size, 6);
  assert.equal(store.readSync(reader, piece, 0, 2, -1), 2);
  assert.equal(piece.toString(), 'cD');
  assert.equal(store.readSync(append, piece, 0, 2, null), 2);
  assert.equal(piece.toString(), 'ab');
  store.ftruncateSync(reader, 1);
  store.writeSync(append, Buffer.from('Z'), 0, 1, null);
  assert.equal(text('/box/deep/view'), 'aZ');
  store.writeSync(reader, Buffer.from('!'), 0, 1, 4n);
  console.log(store.readFileSync('/alias').toString('hex'));
  store.ftruncateSync(reader, 1);
  store.ftruncateSync(reader, 5);
  assert.equal(store.readFileSync('/alias').toString('hex'), '6100000000');
  store.renameSync('/box/shared', '/alias');
  assert.equal(text('/box/shared'), text('/alias'));
  store.symlinkSync('/box/deep', '/target');
  fails(() => store.renameSync('/box', '/target/child'), 'EINVAL', 'rename');
  assert.equal(store.readdirSync('/box').length, 2);
  store.unlinkSync('/alias');
  await store.promises.rm('/box', { recursive: true });
  assert.equal(store.fstatSync(reader).nlink, 0);
  store.closeSync(reader);
  fails(() => store.fstatSync(reader), 'EBADF', 'fstat');
  store.provider.setReadOnly();
  fails(() => store.writeSync(append, Buffer.from('x'), 0, 1, null), 'EROFS', 'write');
  store.closeSync(append);
  fails(() => store.writeFileSync('/new', 'y'), 'EROFS', 'open');
  const events = [];
  await new Promise(resolve => {
    store.close(append, err => { events.push(err.code); resolve(); });
    process.nextTick(() => events.push('tick'));
    events.push('return');
  });
  console.log(events.join(','));
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
