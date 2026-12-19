'use strict';
const { run } = require('node:test');
const assert = require('node:assert/strict');
for (const options of [{ globalSetupPath: 5 }, { signal: 1 }, { forbidOnly: 1 }, { forceExit: 'yes' }]) {
  assert.throws(() => run({ ...options, files: [] }), { code: 'ERR_INVALID_ARG_TYPE' });
}
const stream = run({
  files: [require.resolve('./fixtures/test-tags.cjs')],
  isolation: 'none',
  testTagFilters: ['LOCAL and http.* or İ*', '!slow'],
  testSkipPatterns: /skip pattern/
});
const events = [];
const counts = {};
for (const kind of ['enqueue', 'dequeue', 'start', 'complete', 'pass', 'fail']) {
  stream.on('test:' + kind, data => {
    (counts[kind] ??= []).push([data.name, data.tags]);
    if (kind === 'pass') events.push(data.name);
  });
}
stream.on('end', () => {
  console.log(JSON.stringify(events));
  for (const kind of Object.keys(counts).sort()) console.log(kind, JSON.stringify(counts[kind].sort()));
});
stream.resume();
