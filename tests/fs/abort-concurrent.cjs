'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');

// Shared pool workers own their path-based descriptors privately. A late
// abort must not close a reused descriptor that now belongs to another file.
async function batch(round) {
  const old = await fs.promises.open('previous', 'w+');
  await old.close();
  const held = fs.openSync('held', 'w+');
  const payloads = Array.from({ length: 8 }, (_, i) => Buffer.alloc(16387, round * 8 + i));
  const controllers = payloads.map(() => new AbortController());
  const writes = payloads.map((data, i) => {
    const path = 'job-' + i;
    const options = { signal: controllers[i].signal };
    if (i % 2) return fs.promises.writeFile(path, data, options);
    return new Promise((resolve, reject) => {
      fs.writeFile(path, data, options, err => err ? reject(err) : resolve());
    });
  });
  const duplicate = old.close();
  controllers.forEach(controller => controller.abort(round));
  fs.writeSync(held, 'safe');
  fs.closeSync(held);
  const current = fs.openSync('current', 'w+');
  try {
    fs.writeSync(current, 'start');
    await duplicate;
    const results = await Promise.allSettled(writes);
    for (const [i, result] of results.entries()) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason.code, 'ABORT_ERR');
      assert.equal(result.reason.cause, round);
      assert.ok(fs.readFileSync('job-' + i).equals(payloads[i]));
    }
    fs.writeSync(current, 'end');
  } finally {
    fs.closeSync(current);
  }
  assert.equal(fs.readFileSync('held', 'utf8'), 'safe');
  assert.equal(fs.readFileSync('current', 'utf8'), 'startend');
}
(async () => {
  for (let round = 0; round < 8; round++) await batch(round);
  console.log('done');
})().catch(error => { console.error(error); process.exitCode = 1; });
