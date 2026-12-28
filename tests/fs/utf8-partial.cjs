'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const turn = () => new Promise(resolve => setImmediate(resolve));

async function partial(contentMode, sync, fsync) {
  const file = [contentMode, sync, fsync].join('-');
  const text = contentMode === 'utf8';
  const fd = fs.openSync(file, 'w+');
  const order = [];
  let attempts = 0;
  let syncCalls = 0;
  let asyncCalls = 0;
  function shortWrite(n, data) {
    const bytes = Buffer.from(data);
    const length = ++attempts <= 2 ? 1 : bytes.length;
    return fs.writeSync(n, bytes, 0, length);
  }
  const writer = new fs.Utf8Stream({
    contentMode, sync, fsync, fd,
    fs: {
      writeSync: shortWrite,
      write(n, data, ...args) {
        const done = args.pop();
        process.nextTick(() => done(null, shortWrite(n, data)));
      },
      fsyncSync(n) { syncCalls++; fs.fsyncSync(n); },
      fsync(n, done) {
        asyncCalls++;
        fs.fsyncSync(n);
        process.nextTick(done, null);
      }
    }
  });
  await once(writer, 'ready');
  writer.on('write', n => {
    order.push('write:' + n);
    process.nextTick(() => order.push('tick:' + writer.writing));
  });
  writer.on('drain', () => order.push('drain'));
  const expected = 'AB漢😀';
  const payload = text ? expected : Buffer.from(expected);
  writer.write(payload);
  if (!text) payload.fill(0x5a);
  for (const tag of ['first', 'second']) {
    writer.flush(error => {
      assert.ifError(error);
      order.push(tag);
    });
  }
  assert.equal(writer.listenerCount('error'), sync ? 0 : 2);
  await turn();
  assert.equal(writer.listenerCount('error'), 0);
  assert.equal(attempts, 3);
  assert.equal(syncCalls, fsync ? 1 : 0);
  assert.equal(asyncCalls, !fsync && !sync ? 2 : 0);
  assert.equal(fs.readFileSync(file, 'utf8'), expected);
  assert.equal(order.filter(item => item.startsWith('write:')).length, sync ? 1 : 3);
  console.log(file, order.join(','));
  const closed = once(writer, 'close');
  writer.end();
  await closed;
}

async function threshold(opening) {
  const file = opening ? 'opening' : 'active';
  const writer = new fs.Utf8Stream({
    dest: file, minLength: 3,
    fs: {
      open(path, flags, mode, done) {
        process.nextTick(() => done(null, fs.openSync(path, flags, mode)));
      },
      write(n, data, encoding, done) {
        process.nextTick(() => done(null, fs.writeSync(n, data, encoding)));
      }
    }
  });
  const ready = once(writer, 'ready');
  if (!opening) {
    await ready;
    writer.write('ABC');
    assert.equal(writer.writing, true);
  }
  writer.write('DEF');
  await ready;
  await turn();
  assert.equal(fs.readFileSync(file, 'utf8'), opening ? '' : 'ABC');
  const closed = once(writer, 'close');
  writer.end();
  await closed;
  assert.equal(fs.readFileSync(file, 'utf8'), opening ? 'DEF' : 'ABCDEF');
}

async function main() {
  for (const contentMode of ['utf8', 'buffer']) {
    for (const sync of [false, true]) {
      for (const fsync of [false, true]) await partial(contentMode, sync, fsync);
    }
  }
  await threshold(true);
  await threshold(false);
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
