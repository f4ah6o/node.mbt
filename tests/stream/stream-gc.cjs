'use strict';
const assert = require('node:assert/strict');
const { Readable, Writable, PassThrough } = require('node:stream');
const { finished } = require('node:stream/promises');

async function check() {
  const source = Readable.from([Buffer.from('abc'), Buffer.from('def')]);
  const middle = new PassThrough({ objectMode: true });
  const sink = new Writable({ write(chunk, encoding, done) { done(); } });
  const refs = [source, source._readableState, source.readableBuffer,
                middle, middle._readableState, middle.readableBuffer, sink,
                sink._writableState].map(value => new WeakRef(value));
  await finished(source.pipe(middle).pipe(sink), { cleanup: true });
  return refs;
}

(async () => {
  const refs = await check();
  // Do not enqueue any other next ticks. Otherwise a runtime retaining
  // executed callbacks in queue slots could free them by overwriting them.
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(() => {
    gc();
    resolve();
  }));
  const retained = refs.map(ref => +!!ref.deref());
  assert.deepEqual(retained, Array(refs.length).fill(0));
  console.log('collected', refs.length);
})().catch(error => { console.error(error); process.exitCode = 1; });
