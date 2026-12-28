'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { open, close, write, fsync } = fs;
const path = Buffer.from('item');

async function check(method, borrowed, flush, fault) {
  const controller = new AbortController();
  const options = { flush, mode: '0600', signal: controller.signal };
  const bytes = new ArrayBuffer(6, { maxByteLength: 8 });
  new Uint8Array(bytes).set(Buffer.from('abcdef'));
  const data = new DataView(bytes);
  const failure = Object.assign(new Error('write failed'), { code: 'EWRITE' });
  const closing = new Error('close failed');
  const calls = [];
  fs.writeFileSync(path, 'seed');
  const target = borrowed ? fs.openSync(path, method === 'appendFile' ? 'a' : 'w') : path;
  fs.open = function(file, flag, mode, callback) {
    assert.equal(file, path);
    assert.equal(mode, options.mode);
    calls.push(['open', flag]);
    return open(file, flag, mode, (error, fd) => {
      if (fault === 'resize') bytes.resize(3);
      if (fault === 'empty') bytes.resize(0);
      callback(error, fd);
    });
  };
  let retry = fault === 'retry';
  fs.write = function(fd, view, offset, length, position, callback) {
    assert.equal(view, data);
    assert.equal(position, null);
    calls.push(['write', offset, length]);
    if (retry) {
      retry = false;
      return process.nextTick(callback, null, 0, view);
    }
    if (fault === 'write') return process.nextTick(callback, failure);
    if (fault === 'abort') controller.abort(failure);
    return write(fd, view, offset, Math.min(2, length), position, callback);
  };
  fs.fsync = function(fd, callback) {
    calls.push('fsync');
    if (fault === 'flush') return process.nextTick(callback, failure);
    return fsync(fd, callback);
  };
  fs.close = function(fd, callback) {
    calls.push('close');
    return close(fd, error => callback(error || (fault === 'write' || fault === 'flush' ? closing : null)));
  };
  try {
    const result = await new Promise(resolve => fs[method](target, data, options, resolve));
    if (fault === 'write' || fault === 'flush') {
      if (borrowed) assert.equal(result, failure);
      else {
        assert.ok(result instanceof AggregateError);
        assert.deepEqual(result.errors, [failure, closing]);
        assert.equal(result.code, failure.code);
      }
    } else if (fault === 'abort') {
      assert.equal(result.code, 'ABORT_ERR');
      assert.equal(result.cause, failure);
    } else assert.equal(result, null);
    if (borrowed) assert.ok(fs.fstatSync(target).isFile());
    console.log(JSON.stringify([method, borrowed, flush, fault, calls, fs.readFileSync(path, 'utf8')]));
  } finally {
    Object.assign(fs, { open, close, write, fsync });
    if (borrowed) fs.closeSync(target);
    fs.unlinkSync(path);
  }
}

async function main() {
  for (const method of ['writeFile', 'appendFile']) {
    // A path without a flush uses the independent single-job path.
    await check(method, false, false, 'normal');
    for (const borrowed of [true, false]) {
      for (const fault of ['retry', 'abort', 'write', 'flush']) {
        await check(method, borrowed, true, fault);
      }
    }
    await check(method, true, false, 'retry');
    await check(method, false, true, 'resize');
    await check(method, false, true, 'empty');
  }
  assert.throws(() => fs.writeFile(2 ** 31, 'x', () => {}), { code: 'ERR_INVALID_ARG_TYPE' });
  const signal = AbortSignal.abort();
  let returned = false;
  let called = false;
  fs.writeFile(-1, 'x', { signal }, error => {
    called = true;
    assert.equal(returned, false);
    assert.equal(error.code, 'ABORT_ERR');
  });
  assert.equal(called, true);
  returned = true;
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
