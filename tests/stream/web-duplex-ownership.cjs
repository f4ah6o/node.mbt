'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Writable, Duplex } = require('node:stream');
const { AsyncLocalStorage } = require('node:async_hooks');
const { setImmediate: turn } = require('node:timers/promises');

async function shutdown() {
  const events = [];
  const hold = Promise.withResolvers();
  const r = new ReadableStream({ cancel(err) { events.push(['read', err]); } });
  const w = new WritableStream({ abort(err) { events.push(['write', err]); return hold.promise; } });
  const duplex = Duplex.fromWeb({ readable:r, writable:w });
  const closed = once(duplex, 'close');
  duplex.destroy();
  await turn();
  assert.equal(duplex.closed, false);
  assert.deepEqual(events, [['read', null], ['write', null]]);
  hold.resolve();
  await closed;
  assert.equal(duplex.closed, true);
  assert.equal(w.locked && r.locked, true);
  console.log('shutdown', events.length);
}

async function vector(error) {
  const events = [];
  const context = new AsyncLocalStorage();
  const w = new WritableStream({
    write(chunk) {
      events.push([String(chunk), context.getStore()]);
      if (error && String(chunk) === 'b') throw error;
    },
  });
  const target = Writable.fromWeb(w);
  const closed = new Promise(resolve => target.once('close', resolve));
  const errors = [];
  target.on('error', err => errors.push(err));
  if (error) target.cork();
  for (const value of ['a', 'b', 'c']) {
    context.run(value, () => target.write(value, err => {
      events.push(['cb ' + value, context.getStore(), err?.message]);
    }));
  }
  if (error) context.run('vector', () => target.uncork());
  target.end();
  await closed;
  assert.deepEqual(errors, error ? [error] : []);
  if (error) {
    assert.deepEqual(events, [
      ['a', 'vector'], ['b', 'vector'],
      ['cb a', 'vector', 'bad'], ['cb b', 'vector', 'bad'], ['cb c', 'vector', 'bad'],
    ]);
  } else {
    assert.deepEqual(events, [
      ['a', 'a'], ['cb a', 'a', undefined], ['b', 'a'], ['c', 'a'],
      ['cb b', 'a', undefined], ['cb c', 'a', undefined],
    ]);
  }
  console.log(JSON.stringify(events));
}

let complete = false;
process.on('exit', () => assert(complete));
(async () => {
  await shutdown();
  await vector();
  await vector(new Error('bad'));
  complete = true;
})().catch(err => { console.error(err); process.exitCode = 1; });
