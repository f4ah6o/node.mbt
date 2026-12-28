'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

// Each exception interrupts a different part of the event loop. Isolate them
// in fresh processes so that no pre-existing handle can hide a lost tick.
if (process.argv[2] === undefined) {
  for (const phase of ['startup', 'tick', 'immediate', 'timer', 'microtask', 'beforeExit']) {
    for (const policy of ['event', 'capture']) {
      const result = spawnSync(process.execPath, [__filename, phase, policy],
        { encoding: 'utf8', timeout: 5000 });
      assert.ifError(result.error);
      assert.equal(result.status, 0);
      assert.equal(result.stderr, '');
      console.log(phase, policy, result.stdout.trim());
    }
  }
} else {
  const [phase, policy] = process.argv.slice(2);
  const log = [];
  const note = text => () => log.push(text);
  function onError(error) {
    log.push(error.message);
    process.nextTick(note('recovered tick'));
    queueMicrotask(note('recovered job'));
    setImmediate(note('recovered immediate'));
  }
  if (policy === 'capture') process.setUncaughtExceptionCaptureCallback(onError);
  else process.once('uncaughtException', onError);
  process.on('exit', () => {
    assert.equal(log.length, 10);
    console.log(JSON.stringify(log));
  });
  function run() {
    function fail() {
      log.push('throw');
      throw new Error('caught');
    }
    if (phase === 'tick') process.nextTick(fail);
    if (phase === 'microtask') queueMicrotask(fail);
    process.nextTick(note('pending tick'));
    queueMicrotask(note('pending job'));
    setImmediate(() => {
      log.push('immediate');
      process.nextTick(note('last tick'));
      queueMicrotask(note('last job'));
    });
    if (!['tick', 'microtask'].includes(phase)) fail();
  }
  if (phase === 'immediate') setImmediate(run);
  else if (phase === 'timer') setTimeout(run, 1);
  else if (phase === 'beforeExit') process.once('beforeExit', run);
  else run();
}
