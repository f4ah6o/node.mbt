'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');

async function run(sync, contentMode, fsync) {
  const file = [contentMode, sync, fsync].join('-');
  const fd = fs.openSync(file, 'w+');
  const events = [];
  const text = contentMode === 'utf8';
  function write(n, data, args) {
    assert.equal(n, fd);
    assert.deepEqual(args, text ? ['utf8'] : []);
    assert.equal(Buffer.isBuffer(data), !text);
    events.push('write:' + data.length);
    return fs.writeSync(n, data);
  }
  const writer = new fs.Utf8Stream({
    fd, contentMode, sync, fsync, minLength: 5, maxLength: 6,
    fs: {
      write(n, data, ...args) {
        assert.equal(sync, false);
        const done = args.pop();
        process.nextTick(() => done(null, write(n, data, args)));
      },
      writeSync(n, data, ...args) { return write(n, data, args); },
      fsyncSync(n) { events.push('sync'); fs.fsyncSync(n); },
      fsync(n, done) {
        events.push('flush');
        fs.fsyncSync(n);
        process.nextTick(done, null);
      },
      close(n, done) {
        events.push('close-fd');
        fs.closeSync(n);
        process.nextTick(done, null);
      }
    }
  });
  for (const name of ['ready', 'write', 'drain', 'finish', 'close']) {
    writer.on(name, n => events.push(name + ':' + (n ?? '') + ':' + writer.writing));
  }
  await once(writer, 'ready');
  assert.throws(() => writer.reopen('other'), { code: 'ERR_OPERATION_FAILED' });
  assert.throws(() => writer.flush(null), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(() => writer.write(text ? Buffer.alloc(0) : 'x'), { code: 'ERR_INVALID_ARG_TYPE' });
  const large = text ? 'over-limit' : new Uint16Array(4);
  let dropped;
  writer.on('drop', value => { dropped = value; });
  writer.write(large);
  if (text) assert.equal(dropped, large);
  else {
    assert.ok(Buffer.isBuffer(dropped));
    assert.equal(dropped.buffer, large.buffer);
  }

  function flush() {
    return new Promise((resolve, reject) => {
      writer.flush(function(err) {
        events.push('callback:' + arguments.length + ':' + writer.writing);
        if (err) reject(err);
        else resolve();
      });
      events.push('returned:' + writer.writing);
    });
  }
  await flush();
  writer.write(text ? '日' : Uint8Array.of(1, 2, 3));
  await flush();
  writer.write(text ? 'z' : Buffer.of(4));
  writer.flushSync();
  await new Promise(resolve => setImmediate(resolve));
  const closed = once(writer, 'close');
  writer.end();
  const state = { code: 'ERR_INVALID_STATE', message: /Utf8Stream is destroyed/ };
  assert.throws(() => writer.end(), state);
  await closed;
  for (const method of ['end', 'write', 'reopen', 'flushSync']) {
    assert.throws(() => writer[method](), state);
  }
  let completed = false;
  writer.flush(error => {
    assert.equal(error.code, 'ERR_INVALID_STATE');
    completed = true;
  });
  assert.equal(completed, true);
  writer.flush();
  writer.destroy();
  assert.equal(fs.readFileSync(file).toString('hex'), text ? 'e697a57a' : '01020304');
  console.log(file, events.join(','));
}
async function main() {
  for (const sync of [false, true]) {
    for (const contentMode of ['utf8', 'buffer']) {
      for (const fsync of [false, true]) await run(sync, contentMode, fsync);
    }
  }
  const idle = new fs.Utf8Stream({ dest: 'idle' });
  assert.throws(() => idle.flushSync(), { code: 'ERR_INVALID_STATE', message: /Invalid file descriptor/ });
  await once(idle, 'ready');
  let called = false;
  idle.flush(function() {
    assert.equal(arguments.length, 0);
    called = true;
  });
  assert.equal(called, true);
  const closed = once(idle, 'close');
  idle.destroy();
  await closed;
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
