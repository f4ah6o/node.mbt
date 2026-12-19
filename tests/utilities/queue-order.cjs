'use strict';
const { run } = require('node:test');
const assert = require('node:assert/strict');
for (const options of [
  { shard: 2 }, { shard: { total: 1, index: 2 } }, { shard: { total: 0 } },
  { shard: { total: 2, index: 1 }, watch: true },
  { randomize: 1 }, { randomSeed: 3.5 }, { randomSeed: 2 ** 32 },
  { randomSeed: 1, watch: true }, { randomize: true, rerunFailuresFilePath: 'history' }
]) {
  assert.throws(() => run({ ...options, files: [] }), e => {
    console.log(e.name, e.code, e.message);
    return true;
  });
}
const files = ['global-checks.cjs', 'queue-order-cli.cjs', 'forced-completion.cjs']
  .map(file => require.resolve('./fixtures/' + file));
const events = run({ files, isolation: 'none', randomSeed: 4294967295, shard: { total: 3, index: 2 } });
events.on('test:pass', ({ name, testId, parentId, testNumber }) =>
  console.log('pass', name, testId, parentId, testNumber));
events.on('test:fail', ({ details }) => { throw details.error; });
events.on('test:diagnostic', ({ message }) => {
  if (message.startsWith('Randomized')) console.log(message);
});
events.on('test:summary', ({ success, counts }) => console.log(success, JSON.stringify(counts)));
events.resume();
