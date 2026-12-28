'use strict';

const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const diagnostics = require('node:diagnostics_channel');
const { locks } = require('node:worker_threads');

async function run() {
  const storage = new AsyncLocalStorage();
  const events = [];
  const record = key => events.push([key, storage.getStore()]);
  for (const key of ['start', 'grant', 'end']) {
    diagnostics.subscribe('locks.request.' + key, ({ name }) => {
      if (name === 'queue') record(key);
    });
  }
  let release;
  const holding = storage.run('owner', () => locks.request('queue', () =>
    new Promise(resolve => { release = resolve; })));
  const waiting = storage.run('waiter', () => locks.request('queue', async () => {
    record('entered');
    await Promise.resolve();
    record('resumed');
    return 42;
  }).then(value => {
    record('settled');
    assert.equal(value, 42);
  }));
  assert.equal((await locks.query()).pending.length, 1);
  storage.run('release', release);
  await Promise.all([holding, waiting]);
  assert.deepEqual(events, [
    ['start', 'owner'], ['grant', 'owner'], ['start', 'waiter'],
    ['grant', 'owner'], ['entered', 'owner'], ['end', 'owner'],
    ['resumed', 'owner'], ['end', 'waiter'], ['settled', 'waiter'],
  ]);
  console.log(JSON.stringify(events));

  // A plain return value releases the lock immediately. The end diagnostic
  // still runs as a promise continuation, before the public promise resolves.
  events.length = 0;
  const first = locks.request('queue', () => 1);
  const second = locks.request('queue', { ifAvailable: true }, lock => !!lock);
  record('returned');
  assert.deepEqual(await Promise.all([first, second]), [1, true]);
  assert.deepEqual(events.map(([key]) => key), ['start', 'grant', 'start', 'grant', 'returned', 'end', 'end']);
  console.log(JSON.stringify(events));
}
run().catch(error => { console.error(error); process.exitCode = 1; });
