'use strict';

const assert = require('node:assert/strict');

async function check(readable) {
  const delivered = Promise.withResolvers();
  const stream = readable ?
    new ReadableStream({ cancel(reason) { delivered.resolve(reason); } }) :
    new WritableStream({ abort(reason) { delivered.resolve(reason); } });
  const remote = structuredClone(stream, { transfer:[stream] });
  const invalid = () => {};
  const operation = readable ? remote.cancel(invalid) : remote.abort(invalid);
  await assert.rejects(operation, { name:'DataCloneError', code:25 });
  const error = await delivered.promise;
  assert.equal(error.name, 'DataCloneError');
  assert.equal(error.code, 25);
  console.log(readable ? 'cancel' : 'abort', error.name, error.code);
}

const deadline = setTimeout(() => assert.fail('reason was not delivered'), 5000);
let complete = false;
process.on('exit', () => assert(complete));
(async () => {
  await check(true);
  await check(false);
  complete = true;
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => clearTimeout(deadline));
