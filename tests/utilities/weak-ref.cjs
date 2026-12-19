'use strict';

const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads');
const { aborted, inspect } = require('node:util');
const immediate = () => new Promise(resolve => setImmediate(resolve));

function createTargets() {
  const controller = new AbortController();
  const signal = controller.signal;
  const waiting = aborted(signal, {});
  const ref = new WeakRef({ label: 'live' });
  return { controller, waiting, ref };
}

async function checkpoint() {
  const { controller, waiting, ref } = createTargets();
  globalThis.gc();
  const values = [ref.deref()?.label];
  await Promise.resolve();
  globalThis.gc();
  values.push(ref.deref()?.label);
  await immediate();
  globalThis.gc();
  controller.abort();
  await Promise.resolve();
  values.push(ref.deref() === undefined, inspect(waiting));
  // A dereference is also a keep-alive point in a later job.
  let strong = { label: 'read' };
  const second = new WeakRef(strong);
  await immediate();
  values.push(second.deref()?.label);
  strong = null;
  globalThis.gc();
  values.push(second.deref()?.label);
  await immediate();
  globalThis.gc();
  values.push(second.deref() === undefined);
  return values;
}

function runWorker(mode) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: mode });
    let report;
    worker.on('message', result => { report = result; });
    worker.on('error', reject);
    worker.on('exit', code => resolve([code, report]));
  });
}

async function main() {
  if (isMainThread) {
    console.log(JSON.stringify(await checkpoint()));
    console.log(JSON.stringify(await runWorker('checkpoint')));
    console.log(JSON.stringify(await runWorker('exit')));
  } else if (workerData === 'exit') {
    for (let i = 0; i < 2000; i++) new WeakRef({ i });
    // Exit before draining microtasks. The runtime must release queued roots.
    process.exit(3);
  } else {
    parentPort.postMessage(await checkpoint());
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
