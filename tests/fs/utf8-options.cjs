'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');

async function main() {
  const fd = fs.openSync('options', 'w+');
  const make = options => new fs.Utf8Stream({ fd, ...options });
  for (const options of [null, [], { fs: [] }, { fs: null }, { fd: Buffer.from('dest') }]) {
    assert.throws(() => new fs.Utf8Stream(options), { code: 'ERR_INVALID_ARG_TYPE' });
  }
  for (const key of ['write', 'writeSync', 'fsync', 'fsyncSync', 'close', 'open', 'mkdir', 'mkdirSync']) {
    assert.throws(() => make({ fs: { [key]: null } }), {
      code: 'ERR_INVALID_ARG_TYPE', message: new RegExp('options\\.fs\\.' + key)
    });
  }
  for (const key of ['sync', 'fsync', 'append', 'mkdir', 'retryEAGAIN']) {
    assert.throws(() => make({ [key]: 1 }), { code: 'ERR_INVALID_ARG_TYPE' });
  }
  for (const key of ['minLength', 'maxLength', 'maxWrite', 'periodicFlush', 'maxWriteRetries']) {
    for (const value of [-1, 0.5, 2 ** 32]) {
      assert.throws(() => make({ [key]: value }), { code: 'ERR_OUT_OF_RANGE' });
    }
  }
  assert.throws(() => make({ contentMode: 'bytes' }), {
    name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE'
  });
  assert.throws(() => make({ minLength: 4, maxWrite: 4 }), {
    name: 'RangeError', code: 'ERR_INVALID_ARG_VALUE'
  });

  const reads = [];
  const writer = new fs.Utf8Stream(new Proxy({
    fd, mode: 0o600, minLength: 0xfffffffe, maxLength: 0xffffffff,
    maxWrite: 0xffffffff, maxWriteRetries: 0xffffffff, sync: true,
    append: null, mkdir: 0, retryEAGAIN: false
  }, {
    get(target, key) { reads.push(key); return target[key]; }
  }));
  await once(writer, 'ready');
  console.log(reads.join(','));
  for (const key of ['mode', 'fd', 'file', 'minLength', 'maxLength', 'writing', 'sync',
    'fsync', 'append', 'periodicFlush', 'contentMode', 'mkdir']) {
    const desc = Object.getOwnPropertyDescriptor(fs.Utf8Stream.prototype, key);
    assert.equal(typeof desc.get, 'function');
    assert.equal(Object.hasOwn(writer, key), false);
    assert.equal(desc.set, undefined);
    console.log(key, key === 'fd' ? writer.fd === fd : writer[key]);
  }
  assert.equal(writer.flush.length, 0);
  assert.equal(writer.reopen.length, 1);
  assert.notEqual(writer[Symbol.dispose], writer.destroy);
  const writeSync = fs.writeSync;
  try {
    fs.writeSync = () => assert.fail('the writer must capture fs methods at construction');
    assert.equal(writer.write('queued'), true);
    assert.equal(fs.fstatSync(fd).size, 0);
    writer.flushSync();
  } finally {
    fs.writeSync = writeSync;
  }
  const closed = once(writer, 'close');
  writer[Symbol.dispose]();
  await closed;
  assert.equal(fs.readFileSync('options', 'utf8'), 'queued');

  const asyncWriter = new fs.Utf8Stream({ dest: 'pressure', maxLength: 16387 });
  await once(asyncWriter, 'ready');
  const drops = [];
  asyncWriter.on('drop', data => drops.push(data));
  assert.deepEqual(['x'.repeat(16384), 'ab', 'c', 'd'].map(chunk => asyncWriter.write(chunk)),
    [true, true, false, false]);
  assert.deepEqual(drops, ['d']);
  const done = once(asyncWriter, 'close');
  asyncWriter.end();
  await done;
  assert.equal(fs.statSync('pressure').size, 16387);
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
