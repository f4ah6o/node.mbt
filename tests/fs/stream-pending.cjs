'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const fault = code => code ? Object.assign(new Error(code), { code }) : null;

// Simulate a pending host operation without closing any process-owned fd.
// A failed close, an explicit destroy and a failed transfer can all race.
async function run(kind, destroy, result, closeError = false, flush = false) {
  const events = [];
  const reading = kind === 'read';
  let stream, attempts = 0, pending = false;
  const record = (...values) => events.push(values);
  function transfer(data, size, pos, callback) {
    record('io', size, pos, stream.pos, Array.isArray(data) && data.map(chunk => chunk.length));
    attempts++;
    pending = true;
    process.nextTick(() => {
      record('before', stream.pos, stream.bytesRead ?? stream.bytesWritten);
      if (destroy !== false) {
        stream.destroy(fault(destroy));
        record('destroy', stream.destroyed);
      }
      const error = result === 'zero' || result === 'partial' ? null : fault(result);
      const count = error || result === 'zero' || reading ? 0 :
        result === 'partial' && attempts === 1 ? 1 : size;
      pending = false;
      callback(error, count, data);
      record('after', stream.pos, stream.bytesRead ?? stream.bytesWritten);
    });
  }
  const api = {
    close(fd, callback) {
      assert.equal(pending, false);
      record('close', fd);
      process.nextTick(callback, fault(closeError && 'ECLOSE'));
    },
    fsync(fd, callback) {
      assert.equal(pending, false);
      record('fsync', fd);
      process.nextTick(callback, fault(flush === 'error' && 'EFLUSH'));
    },
    write(fd, buffer, offset, count, pos, callback) { transfer(buffer, count, pos, callback); },
    writev(fd, buffers, pos, callback) {
      transfer(buffers, buffers.reduce((n, b) => n + b.length, 0), pos, callback);
    },
    read(fd, buffer, offset, count, pos, callback) { transfer(buffer, count, pos, callback); }
  };
  const opts = { fd: 111, start: 3, fs: api, highWaterMark: 4, flush: !!flush };
  stream = reading ? fs.createReadStream(null, opts) : fs.createWriteStream(null, opts);
  const closed = new Promise(resolve => stream.on('close', () => {
    record('closed', stream.fd, stream.errored?.code);
    resolve();
  }));
  for (const name of ['error', 'finish', 'end']) {
    stream.on(name, error => record(name, error?.name, error?.code, error?.message, error?.info));
  }
  if (reading) {
    stream.resume();
  } else {
    if (kind === 'writev') {
      stream.cork();
      stream.write('xy', error => record('first', error?.code));
      stream.write('z', error => record('second', error?.code));
    } else {
      stream.write('xyz', error => record('write', error?.code));
    }
    stream.end(error => record('end callback', error?.code));
  }
  await closed;
  console.log(JSON.stringify([kind, destroy, result, closeError, flush, events]));
}

(async () => {
  for (const kind of ['read', 'write', 'writev']) {
    for (const destroy of [false, null, 'EXPLICIT']) {
      for (const result of [null, 'EIO']) await run(kind, destroy, result);
    }
    if (kind === 'read') continue;
    for (const result of ['EAGAIN', 'zero', 'partial']) await run(kind, false, result);
    for (const closeError of [false, true]) {
      await run(kind, false, 'EIO', closeError, 'error');
      await run(kind, false, null, closeError, 'error');
    }
  }
  console.log('done');
})().catch(error => { console.error(error); process.exitCode = 1; });
