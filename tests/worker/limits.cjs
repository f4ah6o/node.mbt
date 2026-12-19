// Runtime-only test. V8 accounts for external buffers separately. QuickJS
// charges them to its single heap, including startup data and the bootstrap.
const { Worker } = require('node:worker_threads');
const assert = require('node:assert/strict');

async function probe(maxOldGenerationSizeMb, size, startup = false) {
  const events = [];
  const workerData = startup ? new Uint8Array(size * 1024 * 1024) : null;
  const worker = new Worker(`
    const { parentPort } = require('node:worker_threads');
    try {
      const bytes = new ArrayBuffer(${size} * 1024 * 1024);
      parentPort.postMessage(bytes.byteLength);
    } catch { parentPort.postMessage('caught'); }
  `, {
    eval: true, workerData,
    resourceLimits: { maxYoungGenerationSizeMb: 8, maxOldGenerationSizeMb },
  });
  worker.on('error', error => events.push(error.code));
  worker.on('message', msg => events.push(msg));
  const code = await new Promise(resolve => worker.once('exit', resolve));
  console.log(JSON.stringify({ maxOldGenerationSizeMb, size, startup, code, events }));
  assert.equal(code, 1);
  assert.deepEqual(events, ['ERR_WORKER_OUT_OF_MEMORY']);
}

async function depth(stackSizeMb) {
  const count = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { workerData } = require('node:worker_threads');
    function enter() { Atomics.add(workerData, 0, 1); enter(); }
    enter();
  `, { eval: true, workerData: count, resourceLimits: { stackSizeMb } });
  const errors = [];
  worker.on('error', error => errors.push(error.name));
  const code = await new Promise(resolve => worker.once('exit', resolve));
  const depth = Atomics.load(count, 0);
  console.log(JSON.stringify({ stackSizeMb, depth, code, errors }));
  assert.equal(code, 1);
  assert.equal(errors.length, 1);
  assert.ok(depth > 0);
  return depth;
}

(async () => {
  if (process.argv[2] === 'cap') {
    await probe(Number(process.argv[3]), 64);
    return;
  }
  await probe(32, 64);
  await probe(32, 36, true);
  await probe(1, 0);
  const small = await depth(0.5);
  const large = await depth(1);
  assert.ok(large > small * 1.4);
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
