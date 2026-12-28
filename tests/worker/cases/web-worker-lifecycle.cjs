'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');

function checkSerialization(worker) {
  const bytes = new ArrayBuffer(2);
  assert.throws(() => worker.postMessage(), { code: 'ERR_MISSING_ARGS' });
  assert.throws(() => worker.postMessage(null, 0), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(() => worker.postMessage(bytes, [bytes, bytes]), { name: 'DataCloneError' });
  assert.equal(bytes.byteLength, 2);
  const options = { [Symbol.iterator]: null, transfer: [bytes] };
  assert.equal(worker.postMessage(bytes, options), undefined);
  assert.equal(bytes.byteLength, 0);
}

(async () => {
  assert.throws(() => new Worker('data:text/javascript,', { type: 'other' }),
    { code: 'ERR_INVALID_ARG_VALUE' });
  const invalid = new Worker('data:text/plain,');
  const failed = new Promise(resolve => { invalid.onerror = resolve; });
  checkSerialization(invalid);
  const event = await failed;
  assert.ok(event instanceof ErrorEvent && event.cancelable && event.target === invalid);
  event.preventDefault();
  assert.equal(event.defaultPrevented, true);
  invalid.terminate();
  checkSerialization(invalid);

  const exited = new Promise(resolve => {
    process.once('worker', thread => resolve(once(thread, 'exit')));
  });
  const source = 'postMessage(1); postMessage(2); close()';
  const worker = new Worker('data:text/javascript,' + encodeURIComponent(source));
  const messages = [];
  worker.onmessage = e => {
    messages.push(['begin', e.data]);
    assert.equal(worker.terminate(), undefined);
    worker.terminate();
  };
  worker.addEventListener('message', e => messages.push(['end', e.data]));
  await exited;
  assert.deepEqual(messages, [['begin', 1], ['end', 1]]);
  checkSerialization(worker);
  console.log(JSON.stringify(messages));
})().catch(error => { console.error(error); process.exitCode = 1; });
