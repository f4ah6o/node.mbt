'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');

async function main() {
  const handle = await fs.promises.open('file', 'w+');
  const proto = Object.getPrototypeOf(handle);
  const operations = [
    ['stat'], ['read', Buffer.alloc(1)], ['readv', [Buffer.alloc(1)]], ['readFile'],
    ['write', 'x'], ['writev', [Buffer.from('v')]], ['writeFile', 'y'], ['appendFile', 'z'],
    ['sync'], ['datasync'], ['truncate', 2], ['chmod', 0o600], ['chown', -1, -1],
    ['utimes', 1600000000, 1600000000]
  ];
  const original = {};
  const invalid = {
    get fd() { assert.fail('a non-handle receiver must not supply a descriptor'); }
  };
  try {
    for (const [name, ...args] of operations) {
      for (const receiver of [invalid, Object.create(proto), 0]) {
        const pending = Reflect.apply(proto[name], receiver, args);
        assert.ok(pending instanceof Promise);
        await assert.rejects(pending, {
          code: 'ERR_INTERNAL_ASSERTION',
          message: /handle must be an instance of FileHandle/
        });
      }
      for (const receiver of [null, undefined]) {
        await assert.rejects(Reflect.apply(proto[name], receiver, args), TypeError);
      }
    }
    for (const name of ['fstat', 'fsync', 'fdatasync', 'ftruncate', 'fchmod', 'fchown', 'futimes']) {
      original[name] = fs[name];
      fs[name] = () => assert.fail('unexpected dispatch to fs.' + name);
    }
    for (const [name, ...args] of operations) await handle[name](...args);
    assert.equal((await handle.stat()).size, 2);
    await fs.promises.truncate('file', 1);
    assert.equal((await handle.stat()).size, 1);
  } finally {
    Object.assign(fs, original);
    await handle.close();
  }
  for (const [name, ...args] of operations) {
    await assert.rejects(handle[name](...args), error => {
      assert.equal(error.code, 'EBADF');
      console.log(name, error.syscall);
      return true;
    });
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
