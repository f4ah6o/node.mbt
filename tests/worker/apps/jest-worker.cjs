const assert = require('node:assert/strict');
const { Worker } = require('jest-worker');
const iconv = require('iconv-lite');

async function run() {
  const pool = new Worker(require.resolve('./job.cjs'), {
    numWorkers: 2, enableWorkerThreads: true, exposedMethods: ['transform'],
    setupArgs: ['結果 '], resourceLimits: { maxYoungGenerationSizeMb: 8 },
  });
  try {
    const data = iconv.encode('x日本語z', 'shift_jis').subarray(1, 7);
    const results = await Promise.all([1, 2, 3, 4].map(n => pool.transform(data, n)));
    assert.equal(new Set(results.map(result => result.id)).size, 2);
    assert.deepEqual(results.map(result => result.output), Array(4).fill('結果 日本語'));
    console.log('parallel', results.map(result => result.value).join(','));
    await assert.rejects(pool.transform(new Uint8Array(0), 1), { name: 'RangeError', message: 'empty input' });
    const next = await pool.transform(data, 7);
    console.log('recovered', next.output, next.value);
  } finally {
    const status = await pool.end();
    assert.equal(status.forceExited, false);
    console.log('ended', status.forceExited);
  }
}
run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
