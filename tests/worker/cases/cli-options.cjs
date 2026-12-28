'use strict';

const assert = require('node:assert/strict');
const { Worker, isMainThread, parentPort } = require('node:worker_threads');

function inspect() {
  const { getOptionValue: get, refreshOptions } = require('internal/options');
  const enabled = get('--experimental-detect-module');
  const warnings = get('--warnings');
  const conditions = get('--conditions');
  assert.equal(get('--no-experimental-detect-module'), !enabled);
  assert.equal(get('--no-warnings'), !warnings);
  assert.equal(get('--expose-internals'), true);
  assert.equal(get('--expose-gc'), undefined);
  assert.equal(get('--eval'), '');
  assert.equal(get('--unknown'), undefined);
  assert.equal(typeof gc, 'function');
  gc();
  const initial = conditions.slice();
  conditions.push('guest');
  assert.equal(get('--conditions'), conditions);
  process.noWarnings = warnings;
  refreshOptions();
  assert.deepEqual(get('--conditions'), initial);
  assert.equal(get('--warnings'), warnings);
  return [enabled, warnings, get('--input-type'), initial];
}

function runWorker(options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, options);
    let message;
    worker.once('message', value => { message = value; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code || !message) reject(new Error('missing worker result'));
      else resolve(message);
    });
  });
}

async function run() {
  const inherited = [false, false, '', ['alpha', 'beta']];
  assert.deepEqual(inspect(), inherited);
  assert.deepEqual(await runWorker({}), inherited);
  assert.deepEqual(await runWorker({ execArgv: ['--expose-internals'] }), [true, true, '', []]);
  const execArgv = ['--expose-internals', '--conditions=child', '--input-type=commonjs'];
  assert.deepEqual(await runWorker({ execArgv }), [true, true, 'commonjs', ['child']]);
  assert.throws(() => new Worker(__filename, { execArgv: ['--expose-gc'] }),
    { code: 'ERR_WORKER_INVALID_EXEC_ARGV' });
  console.log('inherited', inherited.join());
}
if (isMainThread) run().catch(error => { console.error(error); process.exitCode = 1; });
else parentPort.postMessage(inspect());
