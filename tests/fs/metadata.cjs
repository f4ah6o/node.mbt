'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const fsp = fs.promises;
async function main() {
  fs.writeFileSync('sample', 'hello');
  const file = await fsp.open('sample');
  const events = [];
  for (const [name, target] of [['stat', 'sample'], ['lstat', 'sample'], ['fstat', file.fd]]) {
    for (const preempt of [true, false]) {
      const controller = new AbortController();
      const reason = new Error('cancel-' + name);
      if (preempt) controller.abort(reason);
      let phase = 'start';
      fs[name](target, { signal: controller.signal }, function (error) {
        events.push([name, phase, arguments.length, error.name, error.code, error.cause === reason]);
      });
      phase = 'abort';
      if (!preempt) controller.abort(reason);
      phase = 'finished';
    }
    const stat = fs[name + 'Sync'](target, { signal: AbortSignal.abort() });
    assert.equal(stat.size, 5);
  }
  const promises = Array.from({ length: 32 }, (_, index) => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const request = index % 2 ? file.stat(options) : fsp.stat('sample', options);
    controller.abort(index);
    return assert.rejects(request, { code: 'ABORT_ERR', cause: index });
  });
  await Promise.all(promises);
  await file.close();
  const direct = fs.statfsSync('sample');
  const big = await fsp.statfs('sample', { bigint: true });
  assert.equal(BigInt(direct.frsize), big.frsize);
  assert.equal(BigInt(direct.bsize), big.bsize);
  assert.ok(big.frsize > 0n);
  await assert.rejects(fsp.statfs('absent'), { code: 'ENOENT', syscall: 'statfs' });
  const pair = await Promise.all([fsp.stat('sample'), fsp.stat('sample', { bigint: true })]);
  console.log(JSON.stringify(pair.map(value => [value.constructor.name, value instanceof fs.Stats])));
  console.log(direct.constructor.name, big.constructor.name, Object.keys(direct).join(','));
  console.log(JSON.stringify(events));
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
