'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Worker, isMainThread, parentPort } = require('node:worker_threads');
const { once } = require('node:events');
const { getOptionValue } = require('internal/options');

function osTitle() {
  // This is the isolated test executable, never a different process.
  return fs.readFileSync('/proc/self/cmdline', 'utf8').split('\0', 1)[0];
}

function snapshot() {
  return [process.title, osTitle(), getOptionValue('--title'), process.execArgv];
}

if (isMainThread) {
  (async () => {
    assert.equal(process.title, 'main-fixture');
    assert.equal(getOptionValue('--title'), 'main-fixture');
    assert.equal(process.title, osTitle());
    assert.equal(process.argv0, process.execPath);
    const argv = process.argv.slice();
    const log = [snapshot()];
    const worker = new Worker(__filename, {
      env: { NODE_OPTIONS: '--title=env-fixture', TEST_NAME: 'copied-option' },
    });
    const exited = once(worker, 'exit');
    const [start] = await once(worker, 'message');
    assert.deepEqual(start, snapshot());
    process.title = '更新';
    assert.equal(process.title, osTitle());
    worker.postMessage('local');
    const [changed] = await once(worker, 'message');
    assert.deepEqual(changed[0], snapshot());
    assert.equal(process.title, '更新');
    log.push(changed);
    process.title = 'main-again';
    worker.postMessage('done');
    const [end] = await once(worker, 'message');
    assert.deepEqual(end.slice(0, 2), ['worker-only', 'main-again']);
    log.push(end, snapshot(), await exited);
    assert.deepEqual(process.argv, argv);
    assert.equal(getOptionValue('--title'), 'main-fixture');
    console.log(JSON.stringify(log));
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  assert.equal(process.env.TEST_NAME, 'copied-option');
  parentPort.on('message', action => {
    if (action === 'local') {
      const log = [snapshot()];
      for (const value of [17, null, undefined, { name: 'local' }, 'worker-only']) {
        process.title = value;
        assert.equal(process.title, value);
        log.push([typeof process.title, osTitle()]);
      }
      parentPort.postMessage(log);
    } else {
      parentPort.postMessage(snapshot());
      parentPort.close();
    }
  });
  parentPort.postMessage(snapshot());
}
