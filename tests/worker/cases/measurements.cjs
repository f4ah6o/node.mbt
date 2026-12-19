const { once } = require('node:events');
const assert = require('node:assert/strict');
const { Worker, parentPort, workerData } = require('node:worker_threads');

function valid(cpu) {
  for (const k of ['user', 'system']) {
    assert.ok(Number.isFinite(cpu[k]));
    assert.ok(cpu[k] >= 0);
  }
}

if (parentPort) {
  const retained = new Array(32768).fill(42);
  const start = process.threadCpuUsage();
  parentPort.postMessage('busy');
  while (Atomics.load(workerData, 0) === 0) {}
  const elapsed = process.threadCpuUsage(start);
  valid(elapsed);
  parentPort.postMessage('idle');
  parentPort.once('message', () => parentPort.postMessage(retained.length));
} else {
  const ready = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(__filename, { workerData: ready });
  const { eventLoopUtilization } = worker.performance;
  const inactive = { idle: 0, active: 0, utilization: 0 };
  assert.deepEqual(eventLoopUtilization(), inactive);
  const deadline = setTimeout(() => {
    Atomics.store(ready, 0, 1);
    worker.terminate();
    throw new Error('worker measurement timed out');
  }, 5000);
  (async () => {
    assert.equal((await once(worker, 'message'))[0], 'busy');
    const initial = await worker.cpuUsage();
    valid(initial);
    const busy = eventLoopUtilization();
    assert.ok(busy.active > 0 && busy.utilization > 0);
    const [total, delta] = await Promise.all([worker.cpuUsage(), worker.cpuUsage(initial)]);
    valid(delta);
    assert.ok(total.user >= initial.user && total.system >= initial.system);
    const idle = once(worker, 'message');
    Atomics.store(ready, 0, 1);
    assert.deepEqual(await idle, ['idle']);
    let sample;
    do {
      await new Promise(resolve => setTimeout(resolve, 10));
      sample = eventLoopUtilization();
    } while (sample.idle === 0 && worker.threadId > 0);
    const difference = eventLoopUtilization(sample, busy);
    assert.ok(sample.idle > 0 && sample.utilization >= 0 && sample.utilization <= 1);
    assert.equal(difference.idle, sample.idle - busy.idle);
    assert.equal(difference.active, sample.active - busy.active);
    assert.equal(difference.utilization, difference.active / (difference.idle + difference.active));
    const [heap, again] = await Promise.all([worker.getHeapStatistics(), worker.getHeapStatistics()]);
    assert.notEqual(heap, again);
    for (const key of ['total_heap_size', 'used_heap_size', 'heap_size_limit',
      'external_memory', 'total_available_size']) {
      assert.ok(Number.isFinite(heap[key]) && heap[key] >= 0, key);
    }
    assert.ok(heap.used_heap_size > 0 && heap.heap_size_limit >= heap.total_heap_size);
    const result = once(worker, 'message');
    const exit = once(worker, 'exit');
    worker.postMessage('done');
    assert.deepEqual(await result, [32768]);
    assert.deepEqual(await exit, [0]);
    assert.deepEqual(eventLoopUtilization(), inactive);
    clearTimeout(deadline);
    await assert.rejects(worker.cpuUsage(), { code: 'ERR_WORKER_NOT_RUNNING' });
    await assert.rejects(worker.getHeapStatistics(), { code: 'ERR_WORKER_NOT_RUNNING' });
    console.log('CPU while busy, heap on event loop, rejection after exit');
  })().catch(error => {
    Atomics.store(ready, 0, 1);
    worker.terminate();
    clearTimeout(deadline);
    console.error(error);
    process.exitCode = 1;
  });
}
