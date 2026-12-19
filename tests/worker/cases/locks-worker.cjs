const { Worker, locks, parentPort, workerData, isMainThread } = require('node:worker_threads');
const { once } = require('node:events');
const assert = require('node:assert/strict');

async function run() {
  let release;
  const held = locks.request('task', () => new Promise(r => { release = r; }));
  const worker = new Worker(__filename, { workerData: 'task' });
  const [queued] = await once(worker, 'message');
  assert.equal(queued.pending.length, 1);
  const snapshot = await locks.query();
  console.log('waiting', snapshot.held.length, snapshot.pending.length,
              snapshot.held[0].clientId !== queued.pending[0].clientId);
  const ready = once(worker, 'message');
  release();
  await held;
  console.log('ready', (await ready)[0]);
  const available = await locks.request('task', { ifAvailable: true }, lock => !!lock);
  assert.equal(available, false);
  const acquired = locks.request('task', lock => lock.name);
  const exit = once(worker, 'exit');
  worker.postMessage('release');
  const [code] = await exit;
  console.log('released', code, await acquired);
  console.log('snapshot', JSON.stringify(await locks.query()));
}
if (isMainThread) {
  const guard = setTimeout(() => { throw new Error('lock was never granted'); }, 4000);
  run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => clearTimeout(guard));
} else {
  const ready = once(parentPort, 'message');
  locks.request(workerData, lock => {
    parentPort.postMessage(lock.mode);
    return ready;
  });
  locks.query().then(state => parentPort.postMessage(state));
}
