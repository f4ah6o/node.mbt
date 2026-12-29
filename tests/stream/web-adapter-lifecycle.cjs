'use strict';

const assert = require('node:assert/strict');
const { Readable, Writable, Duplex, PassThrough } = require('node:stream');
const { once } = require('node:events');
const { setImmediate: turn } = require('node:timers/promises');

async function readSide() {
  const src = new Readable({ read() {} });
  const reader = Readable.toWeb(src).getReader();
  const stopped = assert.rejects(reader.closed, error =>
    error.name === 'AbortError' && error.code === 'ABORT_ERR' &&
    error.cause?.code === 'ERR_STREAM_PREMATURE_CLOSE');
  src.destroy();
  await stopped;
  const listeners = src.listenerCount('error');
  assert.equal(listeners, 1);
  for (let i = 0; i < 3; i++) {
    const again = Readable.toWeb(src).getReader();
    await assert.rejects(again.closed, { code:'ABORT_ERR' });
    assert.equal(src.listenerCount('error'), listeners);
  }
  const reason = new Error('cancelled');
  const second = new Readable({ read() {} });
  const closed = new Promise(resolve => second.once('close', resolve));
  await Readable.toWeb(second).cancel(reason);
  await closed;
  assert.equal(second.errored, reason);
}

async function writeSide() {
  const sink = new Writable({ write(chunk, enc, cb) { cb(); } });
  const writer = Writable.toWeb(sink).getWriter();
  const stopped = assert.rejects(writer.closed, { code:'ABORT_ERR' });
  sink.end();
  await stopped;
  const actions = [];
  const target = new WritableStream({
    close() { actions.push('close'); },
    abort(err) { actions.push(err); },
  });
  const adapted = Writable.fromWeb(target);
  const closed = once(adapted, 'close');
  adapted.destroy();
  await closed;
  assert.deepEqual(actions, ['close']);
  const error = new Error('stop');
  const aborted = Writable.fromWeb(new WritableStream({
    abort(reason) {
      actions.push(reason);
      throw new Error('secondary');
    },
  }));
  const reported = once(aborted, 'error');
  aborted.destroy(error);
  assert.equal((await reported)[0], error);
  assert.deepEqual(actions, ['close', error]);
}

async function pair() {
  const stream = new PassThrough();
  const closed = once(stream, 'close');
  stream.destroy();
  await closed;
  const { readable, writable } = Duplex.toWeb(stream);
  assert.equal((await readable.getReader().read()).done, true);
  const writer = writable.getWriter();
  await writer.closed;
  assert.equal(writer.desiredSize, 0);
  const fresh = new PassThrough();
  assert.throws(() => Readable.toWeb(fresh, []), {code:'ERR_INVALID_ARG_TYPE'});
  assert.throws(() => Duplex.toWeb(fresh, { readableType:'text' }), {code:'ERR_INVALID_ARG_VALUE'});
  fresh.destroy();
  await turn();
}

let completed = false;
process.on('exit', () => assert.equal(completed, true));
(async () => {
  await readSide();
  await writeSide();
  await pair();
  completed = true;
  console.log('read, write, pair');
})().catch(error => { console.error(error); process.exitCode = 1; });
