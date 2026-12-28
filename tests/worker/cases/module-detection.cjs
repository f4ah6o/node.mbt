'use strict';

const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const yes = '--experimental-detect-module';
const no = '--no-experimental-detect-module';

function runWorker(entry, flags, options = {}) {
  return new Promise(resolve => {
    const worker = new Worker(entry, {
      eval: true, execArgv: ['--no-warnings', ...flags], ...options,
    });
    const trace = [];
    worker.on('message', data => trace.push(data));
    worker.once('error', err => trace.push(err.name));
    worker.once('exit', code => resolve([...trace, code]));
  });
}

async function run() {
  assert.throws(() => require('internal/options'), { code: 'MODULE_NOT_FOUND' });
  for (const name of [yes, no, 'no_experimental_detect_module'])
    assert.equal(process.allowedNodeEnvironmentFlags.has(name), true);
  const source = `
    import { parentPort } from 'node:worker_threads';
    export const answer = 42;
    parentPort.postMessage('inside');
  `;
  const syntax = ['SyntaxError', 1];
  const loaded = ['inside', 0];
  assert.deepEqual(await runWorker(source, [yes, no]), syntax);
  assert.deepEqual(await runWorker(source, [no, yes]), loaded);
  assert.deepEqual(await runWorker(source, ['--no_experimental_detect_module=true']), syntax);
  assert.deepEqual(await runWorker(source, [no, '--input-type=module']), loaded);
  assert.deepEqual(await runWorker(source, [yes, '--input-type=commonjs']), syntax);
  const env = { NODE_OPTIONS: no };
  assert.deepEqual(await runWorker(source, [], { env }), syntax);
  assert.deepEqual(await runWorker(source, [yes], { env }), loaded);

  const root = mkdtempSync(join(tmpdir(), 'module-detection-'));
  try {
    const file = join(root, 'auto.js');
    const esm = join(root, 'explicit.mjs');
    writeFileSync(file, source);
    writeFileSync(esm, source);
    assert.deepEqual(await runWorker(file, [no], { eval: false }), syntax);
    assert.deepEqual(await runWorker(esm, [no], { eval: false }), loaded);
    const path = JSON.stringify(file);
    const load = "const { parentPort }=require('node:worker_threads');";
    const sync = load + 'parentPort.postMessage(require(' + path + ').answer)';
    const async = load + 'import(' + path + ').then(m => parentPort.postMessage(m.answer),' +
      'err => parentPort.postMessage(err.code))';
    assert.deepEqual(await runWorker(sync, [no]), ['inside', 42, 0]);
    assert.deepEqual(await runWorker(sync, [yes, '--no-require-module']), syntax);
    assert.deepEqual(await runWorker(async, [yes]), ['inside', 42, 0]);
    assert.deepEqual(await runWorker(async, [no]), ['ERR_REQUIRE_CYCLE_MODULE', 0]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log('module detection', ...loaded, ...syntax);
}
run().catch(error => { console.error(error); process.exitCode = 1; });
