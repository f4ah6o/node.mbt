const { locks } = require('node:worker_threads');
const { AsyncLocalStorage } = require('node:async_hooks');
const assert = require('node:assert/strict');
const dc = require('node:diagnostics_channel');

async function run() {
  assert.equal(locks, navigator.locks);
  assert.equal(navigator.hardwareConcurrency, require('node:os').availableParallelism());
  assert.ok(navigator instanceof Navigator);
  console.log('navigator', navigator.userAgent, navigator.platform, navigator.language,
              Object.isFrozen(navigator.languages), navigator.languages === navigator.languages);
  const events = [];
  for (const event of ['start', 'grant', 'miss', 'end']) {
    dc.subscribe('locks.request.' + event, data => {
      if (data.name === 'trace') events.push([event, data.mode, data.error?.message]);
    });
  }
  await locks.request('trace', async lock => {
    assert.equal(lock.name, 'trace');
    assert.equal(lock.mode, 'exclusive');
    const miss = await locks.request('trace', { ifAvailable: true }, unavailable => unavailable);
    assert.equal(miss, null);
  });
  await assert.rejects(locks.request('trace', async () => { throw new Error('rejected'); }), /rejected/);
  console.log('diagnostics', JSON.stringify(events));
  const storage = new AsyncLocalStorage();
  let release;
  const readers = locks.request('queue', { mode: 'shared' }, () => new Promise(r => { release = r; }));
  const order = [];
  const writer = storage.run(42, () => locks.request('queue', lock => {
    order.push([lock.mode, storage.getStore()]);
  }));
  const reader = locks.request('queue', { mode: 'shared' }, lock => order.push([lock.mode]));
  const snapshot = await locks.query();
  assert.equal(snapshot.held.length, 1);
  assert.equal(snapshot.pending.length, 2);
  assert.equal(new Set([...snapshot.held, ...snapshot.pending].map(l => l.clientId)).size, 1);
  release();
  await Promise.all([readers, writer, reader]);
  console.log('queued', JSON.stringify(order));
  const controller = new AbortController();
  await locks.request('abort', async () => {
    const pending = locks.request('abort', { signal: controller.signal }, () => {
      throw new Error('aborted callback ran');
    });
    controller.abort('cancelled');
    await pending.catch(reason => console.log('aborted', reason));
  });
  const holder = locks.request('steal', async () => 'held');
  const stolen = locks.request('steal', { steal: true }, lock => lock.name);
  console.log('stolen', await holder.catch(e => e.name), await stolen);
  for (const [name, options] of [
    ['-reserved', {}], ['x', { mode: 'invalid' }], ['x', { mode: 'shared', steal: true }],
    ['x', { ifAvailable: true, steal: true }], ['x', { ifAvailable: true, signal: controller.signal }],
  ]) {
    await locks.request(name, options, () => {}).catch(error => console.log(error.name, error.code));
  }
  console.log('empty', JSON.stringify(await locks.query()));
}
run().catch(error => { console.error(error); process.exitCode = 1; });
