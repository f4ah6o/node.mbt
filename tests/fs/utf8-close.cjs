'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');

async function destroyDuringWrite(queued) {
  const path = queued ? 'queued' : 'active';
  const fd = fs.openSync(path, 'w+');
  const events = [];
  const writer = new fs.Utf8Stream({
    fd,
    fs: {
      write(n, data, encoding, done) {
        events.push('submit');
        process.nextTick(() => {
          const count = fs.writeSync(n, data, encoding);
          events.push('written');
          done(null, count);
        });
      },
      fsync(n, done) {
        events.push('sync');
        process.nextTick(() => {
          fs.fsyncSync(n);
          done(null);
        });
      },
      close(n, done) {
        events.push('close');
        fs.closeSync(n);
        process.nextTick(done, null);
      }
    }
  });
  await once(writer, 'ready');
  const closed = new Promise(resolve => writer.once('close', resolve));
  writer.on('error', error => events.push(error.code));
  writer.on('write', n => events.push('write:' + n));
  writer.write('abc');
  if (queued) writer.write('def');
  writer.flush(error => events.push('flush:' + (error?.code ?? 'ok')));
  writer.destroy();
  writer.destroy();
  await closed;
  assert.equal(fs.readFileSync(path, 'utf8'), 'abc');
  const result = queued ? ['ERR_INVALID_STATE', 'flush:ERR_INVALID_STATE'] : ['flush:ok'];
  assert.deepEqual(events, ['submit', 'sync', 'written', 'write:3', ...result, 'close']);
  console.log(path, events.join(','));
}

async function failOpen() {
  const writer = new fs.Utf8Stream({ dest: 'missing/file' });
  const notifications = [];
  writer.on('error', error => notifications.push(error.code));
  writer.write('pending');
  const error = await new Promise(resolve => writer.flush(resolve));
  assert.equal(error.code, 'ENOENT');
  assert.deepEqual(notifications, ['ENOENT']);
  assert.equal(writer.listenerCount('error'), 1);
  assert.equal(writer.writing, false);
  writer.destroy();
}

async function main() {
  await destroyDuringWrite(false);
  await destroyDuringWrite(true);
  await failOpen();
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
