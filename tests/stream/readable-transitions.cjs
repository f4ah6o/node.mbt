'use strict';

const assert = require('node:assert/strict');
const { Readable, PassThrough } = require('node:stream');
const { once } = require('node:events');

async function consume() {
  const source = new PassThrough({ highWaterMark: 1 });
  source.resume();
  const queued = source.write('x');
  assert.equal(queued, false);
  assert.equal(source.readableLength, 1);
  assert.equal(source.readableDidRead, false);
  source.end();
  await once(source, 'end');
  console.log('discarded', source.readableDidRead, source.readableLength);

  const input = new Readable({ read() {} });
  input.push('x');
  input.push(null);
  assert.equal(input.read(1).toString(), 'x');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(input.readableEnded, false);
  assert.equal(input.read(), null);
  await once(input, 'end');
  console.log('exact', input.readableEnded);

  for (const sync of [true, false]) {
    const error = Error('already destroyed');
    const prior = new Readable({
      read() {},
      destroy(reason, done) {
        if (sync) done(reason);
        else setImmediate(done, reason);
      },
    });
    prior.destroy(error);
    await assert.rejects(prior.iterator().next(), reason => reason === error);
    console.log('closed', sync, prior.closed, prior.errored === error);
  }

  const queuedSource = new Readable({ read() {} });
  queuedSource.push('before close');
  queuedSource.destroy();
  await once(queuedSource, 'close');
  console.log('retained', queuedSource.read().toString(), queuedSource.read());
}

consume().catch(error => { console.error(error); process.exitCode = 1; });
