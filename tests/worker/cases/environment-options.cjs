'use strict';
const { Worker, SHARE_ENV } = require('node:worker_threads');
const assert = require('node:assert/strict');
const source = `
  require('node:worker_threads').parentPort.postMessage([
    process.execArgv, process.env.NODE_OPTIONS, process.sourceMapsEnabled, process.features.typescript
  ]);
`;

function run(options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(source, { ...options, eval: true });
    let result;
    worker.once('message', x => { result = x; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code || !result) return reject(new Error('worker failed ' + code));
      resolve(result);
    });
  });
}
async function main() {
  const original = process.env.NODE_OPTIONS;
  const changed = '--strip-types --no-enable-source-maps';
  process.env.NODE_OPTIONS = changed;
  try {
    for (const options of [{}, { env: SHARE_ENV }, { execArgv: [] }, { env: {} },
      { env: { NODE_OPTIONS: '--no-strip-types' }, execArgv: ['--strip-types', '--enable-source-maps'] }]) {
      console.log(JSON.stringify(await run(options)));
    }
    for (const value of ['--unknown', '--require', '--input-type=bad', '--disable-warning', '"broken']) {
      assert.throws(() => new Worker('', { eval: true, env: { NODE_OPTIONS: value } }), error => {
        assert.equal(error.code, 'ERR_WORKER_INVALID_EXEC_ARGV');
        console.log(JSON.stringify([error.name, error.code, error.message]));
        return true;
      });
    }
  } finally {
    if (original === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = original;
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
