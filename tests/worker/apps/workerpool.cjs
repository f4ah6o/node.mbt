'use strict';
const assert = require('node:assert/strict');
const workerpool = require('workerpool');

async function main() {
  const pending = new Int32Array(new SharedArrayBuffer(4));
  const pool = workerpool.pool(require.resolve('./workerpool-job.cjs'), {
    workerType: 'thread', minWorkers: 2, maxWorkers: 2,
    workerThreadOpts: { workerData: { label: '変換', pending } },
  });
  const progress = [];
  try {
    const inputs = Array.from({ length: 6 }, (_, i) => {
      const bytes = new Uint8Array(520);
      bytes.fill(i);
      bytes[0] = 255;
      return bytes.subarray(4, 516);
    });
    const output = await Promise.all(inputs.map((view, i) => pool.exec('transform', [view, i], {
      transfer: [view.buffer], on: value => progress.push(value),
    })));
    assert.equal(new Set(output.map(row => row.id)).size, 2);
    assert.equal(Atomics.load(pending, 0), 2);
    assert.equal(progress.length, inputs.length);
    assert.ok(inputs.every(view => view.buffer.detached));
    for (const [i, item] of output.entries()) {
      assert.equal(item.label, '変換');
      assert.equal(item.bytes.length, 512);
      assert.equal(item.bytes.byteOffset, 4);
      assert.equal(new Uint8Array(item.bytes.buffer)[0], 255);
      assert.ok(item.bytes.every(value => value === 2 * i + 1));
    }
    console.log('progress', JSON.stringify(progress.sort((a, b) => a[0] - b[0])));
    console.log('result', output[0].label, output.map(item => item.bytes[0]).join(','));
    try {
      await pool.exec('transform', [new Uint8Array(), 7]);
      throw new Error('worker should reject empty input');
    } catch (error) {
      assert.equal(error.message, 'empty payload');
      console.log('rejected', error.name, error.message);
    }
    const retry = await pool.exec('transform', [Uint8Array.of(42), 8]);
    assert.equal(retry.bytes[0], 51);
    console.log('recovered', retry.bytes[0]);
  } finally {
    await pool.terminate(false, 5000);
  }
  assert.equal(pool.stats().totalWorkers, 0);
  console.log('stopped');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
