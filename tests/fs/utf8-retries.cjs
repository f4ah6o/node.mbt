'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');

async function retry(sync, contentMode, middle) {
  const path = [sync, contentMode, middle].join('-');
  const fd = fs.openSync(path, 'w+');
  const events = [];
  const replies = ['EAGAIN', middle, 'EBUSY'];
  function attempt(n, data) {
    const bytes = Buffer.from(data);
    const value = replies.shift() ?? bytes.length;
    if (typeof value === 'string') throw Object.assign(new Error(value), { code: value });
    return fs.writeSync(n, bytes, 0, value);
  }
  const writer = new fs.Utf8Stream({
    fd, sync, contentMode, minLength: 4, maxWriteRetries: 1,
    retryEAGAIN(error, active, queued) {
      events.push([error.code, active, queued]);
      return true;
    },
    fs: {
      writeSync: attempt,
      write(n, data, ...args) {
        const done = args.pop();
        process.nextTick(() => {
          let count;
          try { count = attempt(n, data); }
          catch (error) { return done(error); }
          done(null, count);
        });
      }
    }
  });
  await once(writer, 'ready');
  writer.on('error', error => events.push(['error', error.code]));
  writer.on('write', n => events.push(['write', n]));
  writer.write(contentMode === 'utf8' ? 'xyz' : Buffer.from('xyz'));
  const error = await new Promise(resolve => writer.flush(resolve));
  const completed = !sync && middle > 0;
  if (completed) {
    assert.ifError(error);
    assert.deepEqual(events, [['EAGAIN', 3, 0], ['write', 1], ['EBUSY', 2, 0], ['write', 2]]);
  } else {
    assert.equal(error.code, 'EBUSY');
    assert.deepEqual(events, [['EAGAIN', 3, 0], ['write', 0], ['error', 'EBUSY']]);
  }
  const closed = once(writer, 'close');
  writer.destroy();
  await closed;
  assert.equal(fs.readFileSync(path, 'utf8'), completed ? 'xyz' : 'xyz'.slice(0, middle));
  console.log(path, JSON.stringify(events));
}
async function main() {
  for (const sync of [false, true]) {
    for (const contentMode of ['utf8', 'buffer']) {
      for (const middle of [0, 1]) await retry(sync, contentMode, middle);
    }
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
