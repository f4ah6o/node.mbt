'use strict';
const { Worker, isMainThread, parentPort, MessagePort } = require('node:worker_threads');
const { createHook, executionAsyncResource } = require('node:async_hooks');
const assert = require('node:assert/strict');

if (isMainThread) {
  const resources = new Map();
  createHook({
    init(id, type, trigger, resource) {
      if (type === 'WORKER' || type === 'MESSAGEPORT') resources.set(id, [type, resource]);
    },
    destroy(id) { resources.delete(id); },
  }).enable();
  const active = () => [...resources.values()]
    .filter(([, resource]) => resource.hasRef()).map(([type]) => type);
  const worker = new Worker(__filename, { stdout: true });
  assert.deepEqual(active(), ['WORKER']);
  worker.unref();
  assert.deepEqual(active(), []);
  const noop = () => {};
  worker.on('message', noop);
  assert.deepEqual(active(), ['MESSAGEPORT']);
  worker.off('message', noop);
  assert.deepEqual(active(), []);
  worker.ref();
  assert.deepEqual(active(), ['WORKER', 'MESSAGEPORT']);
  let output = '';
  worker.stdout.on('data', bytes => { output += bytes; });
  worker.once('message', value => {
    assert.equal(value, 'ready');
    assert.ok(executionAsyncResource() instanceof MessagePort);
    worker.postMessage('frontend');
  });
  worker.on('exit', code => {
    assert.equal(code, 0);
    assert.deepEqual(active(), ['WORKER']);
    assert.equal(worker.listenerCount('message'), 0);
    assert.equal(output, 'after close\n');
    console.log('completed', code, output.trim());
    setImmediate(() => {
      assert.equal(worker.eventNames().length, 0);
      assert.deepEqual(active(), []);
      console.log('released');
    });
  });
} else {
  parentPort.once('message', value => {
    assert.equal(value, 'frontend');
    parentPort.close();
    process.stdout.write('after close\n');
  });
  parentPort.postMessage('ready');
}
