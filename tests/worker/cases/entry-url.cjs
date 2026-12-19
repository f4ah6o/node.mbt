const { Worker } = require('node:worker_threads');
const assert = require('node:assert/strict');

const body = `
  import { parentPort, workerData } from 'node:worker_threads';
  const value = await Promise.resolve(workerData + 1);
  parentPort.postMessage([value, import.meta.url, import.meta.main, process.argv.slice(1)]);
`;

async function run() {
  for (const entry of [
    'data:text/javascript;charset=utf-8,' + encodeURIComponent(body),
    'data:application/javascript;base64,' + Buffer.from(body).toString('base64'),
  ]) {
    const url = new URL(entry);
    const worker = new Worker(url, { workerData: 41, argv: ['--option', '日本語'] });
    let result;
    worker.once('message', value => { result = value; });
    const code = await new Promise(resolve => worker.once('exit', resolve));
    assert.equal(code, 0);
    assert.deepEqual(result, [42, url.href, true, ['--option', '日本語']]);
    console.log('entry', result[0], result[2], result[3].join(','));
  }
  const invalid = new Worker(new URL('data:text/plain,'));
  invalid.once('error', error => console.log(error.code));
  invalid.once('exit', code => console.log('invalid', code));
}
run().catch(error => { console.error(error); process.exitCode = 1; });
