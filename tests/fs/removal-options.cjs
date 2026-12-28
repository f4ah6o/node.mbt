'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');

async function check(mode, op, file, options) {
  let deferred = false;
  try {
    if (mode === 'sync') fs[op + 'Sync'](file, options);
    else if (mode === 'callback') {
      await new Promise((resolve, reject) => {
        fs[op](file, options, error => error ? reject(error) : resolve());
        deferred = true;
      });
    } else {
      const promise = fs.promises[op](file, options);
      deferred = true;
      await promise;
    }
    console.log(mode, op, deferred, 'ok');
  } catch (error) {
    const result = [mode, op, deferred, error.constructor.name, error.name, error.code,
      error.errno, error.syscall, error.path, String(error), Object.keys(error), error.info];
    console.log(JSON.stringify(result).replaceAll(process.cwd(), '$cwd'));
    if (error.code === 'ERR_FS_EISDIR') {
      error.path = 'changed';
      assert.ok(Buffer.isBuffer(error.info.path));
      assert.equal(error.path, 'changed');
      error.errno = 1;
      assert.equal(error.info.errno, 1);
    }
  }
}

async function run() {
  fs.mkdirSync('dir');
  fs.writeFileSync('dir/leaf', 'safe');
  for (const mode of ['sync', 'callback', 'promise']) {
    for (const op of ['rm', 'rmdir']) {
      for (const value of [null, [], { force: 'yes', recursive: null },
        Object.create({ force: true }), { get force() { throw Error('getter'); } }]) {
        await check(mode, op, 'missing', value);
      }
      for (const option of ['force', 'recursive', 'retryDelay', 'maxRetries']) {
        for (const value of [undefined, null, true, -1, 0.5, 0x7fffffff, 0x80000000,
          0xffffffff, 0x100000000]) {
          await check(mode, op, 'missing', Object.freeze({ [option]: value }));
        }
      }
      for (const options of [{ force: 0 }, { recursive: 1 }, []]) {
        await check(mode, op, null, options);
      }
    }
    for (const path of ['dir', Buffer.from('dir'), pathToFileURL('dir')]) {
      await check(mode, 'rm', path);
    }
    for (const recursive of [true, false]) {
      await check(mode, 'rm', 'dir/leaf/item', { force: true, recursive });
    }
  }
  assert.equal(fs.readFileSync('dir/leaf', 'utf8'), 'safe');
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
