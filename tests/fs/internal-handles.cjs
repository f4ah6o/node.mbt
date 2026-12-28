'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const { Writable } = require('node:stream');

async function run() {
  if (process.argv[2] !== 'child') {
    assert.throws(() => require('internal/fs/sync_write_stream'), { code: 'MODULE_NOT_FOUND' });
    const result = spawnSync(process.execPath, ['--expose-internals', __filename, 'child'],
      { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /internal\/test\/binding/);
    process.stdout.write(result.stdout);
    return;
  }
  const { internalBinding } = require('internal/test/binding');
  const { FileHandle: RawHandle } = internalBinding('fs');
  const { FileHandle } = require('internal/fs/promises');
  const { getStatFsFromBinding } = require('internal/fs/utils');
  const binding = internalBinding('fs');
  for (const bigint of [true, false]) {
    const sync = binding.statfs('.', bigint);
    const callback = await new Promise((resolve, reject) => {
      const request = new binding.FSReqCallback(bigint);
      request.oncomplete = (error, result) => error ? reject(error) : resolve(result);
      binding.statfs('.', bigint, request);
    });
    const promised = await binding.statfs('.', bigint, binding.kUsePromises);
    for (const raw of [sync, callback, promised]) {
      assert.ok(raw instanceof (bigint ? BigInt64Array : Float64Array));
      assert.equal(raw.length, 8);
      assert.deepEqual(Object.values(getStatFsFromBinding(raw)), [...raw]);
    }
  }
  const SyncWriteStream = require('internal/fs/sync_write_stream');
  for (const autoClose of [undefined, false, true]) {
    const fd = fs.openSync('item', 'w');
    const out = new SyncWriteStream(fd, { autoClose });
    assert.ok(out instanceof Writable);
    assert.equal(out.destroySoon, out.destroy);
    const seen = [];
    out._write(Buffer.from('x'), null, error => {
      assert.ifError(error);
      seen.push('write', fs.readFileSync('item', 'utf8'));
    });
    seen.push('after');
    const closed = once(out, 'close');
    if (autoClose === undefined) out.end('y');
    else out.destroySoon();
    await closed;
    if (autoClose === false) {
      assert.equal(fs.fstatSync(fd).size, 1);
      fs.closeSync(fd);
    } else {
      assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
    }
    console.log(out.fd, out.readable, out.autoClose, out.destroyed, seen.join(','));
  }

  const fd = fs.openSync('item', 'r');
  const raw = new RawHandle(fd);
  const file = new FileHandle(raw);
  assert.equal(raw.fd, fd);
  assert.equal(file.fd, fd);
  assert.equal(await file.readFile('utf8'), 'x');
  await file.close();
  assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
  console.log('closed', file.fd, raw.fd);
  const missing = 1 << 29;
  assert.throws(() => fs.fstatSync(missing), { code: 'EBADF' });
  const invalid = new FileHandle(new RawHandle(missing));
  await assert.rejects(invalid.close(), { code: 'EBADF', syscall: 'close' });
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
