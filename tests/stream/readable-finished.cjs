'use strict';
const assert = require('node:assert/strict');
const { Readable, PassThrough, finished, promises } = require('node:stream');
const { once } = require('node:events');
const turn = () => new Promise(resolve => setImmediate(resolve));
const counts = s => ['end', 'finish', 'error', 'close'].map(key => s.listenerCount(key));

async function callbacks() {
  const s = new Readable({ read() {} });
  const invalid = { name:'TypeError', code:'ERR_INVALID_ARG_TYPE' };
  assert.throws(() => finished(s, 'no'), invalid);
  assert.throws(() => finished(s, [], () => {}), invalid);
  assert.throws(() => finished(s, { signal:null }, () => {}), invalid);
  assert.throws(() => promises.finished(s, { cleanup:1 }), invalid);
  await assert.rejects(promises.finished(s, false), invalid);
  let count = 0;
  const clean = finished(s, { cleanup:true }, function () {
    assert.equal(this, s);
    assert.equal(arguments.length, 0);
    count++;
  });
  s.push(null);
  s.resume();
  await once(s, 'close');
  assert.equal(count, 1);
  assert.deepEqual(counts(s), [1, 1, 1, 1]);
  clean();
  assert.deepEqual(counts(s), [0, 0, 0, 0]);
  const stop = finished(s, () => assert.fail('cleanup must cancel scheduled completion'));
  stop();
  await turn();
  assert.deepEqual(counts(s), [0, 0, 0, 0]);
  await promises.finished(s, { signal:AbortSignal.abort('late'), cleanup:true });
  assert.deepEqual(counts(s), [0, 0, 0, 0]);
}

async function abort() {
  const input = new Readable({ read() {} });
  const controller = new AbortController();
  const reason = new Error('stopped');
  let failure;
  finished(input, { signal:controller.signal }, e => { failure = e; });
  controller.abort(reason);
  assert.equal(failure.code, 'ABORT_ERR');
  assert.equal(failure.cause, reason);
  assert.deepEqual(counts(input), [0, 0, 0, 0]);
  assert.equal(input.destroyed, false);
  input.destroy();
  const stream = new PassThrough();
  const done = promises.finished(stream, { cleanup:true });
  stream.resume().end('done');
  await done;
  assert.deepEqual(counts(stream), [0, 0, 0, 0]);
}

async function web() {
  let controller;
  const input = new ReadableStream({ start(c) { controller = c; } });
  const log = [];
  const cleanup = finished(input, function (err) {
    assert.equal(this, input);
    assert.equal(arguments.length, 1);
    assert.equal(err, undefined);
    log.push('done');
  });
  cleanup();
  controller.close();
  await Promise.resolve();
  log.push('promise');
  await turn();
  assert.deepEqual(log, ['promise', 'done']);
  assert.equal(input.locked, false);
  const writer = new WritableStream();
  const ctl = new AbortController();
  const result = promises.finished(writer, { signal:ctl.signal });
  await writer.close();
  ctl.abort('late');
  await assert.rejects(result, { code:'ABORT_ERR', cause:'late' });
}

let complete = false;
process.on('exit', () => assert.ok(complete));
(async () => {
  await callbacks();
  await abort();
  await web();
  complete = true;
  console.log('stream completion ok');
})().catch(error => { console.error(error); process.exitCode = 1; });
