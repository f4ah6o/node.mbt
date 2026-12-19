'use strict';
const { run } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const result = run({
  files: [join(__dirname, 'fixtures', 'test-outcomes.cjs')],
  isolation: 'none'
});
let summary;
for (const name of ['test:pass', 'test:fail']) {
  result.on(name, info => {
    const error = info.details?.error;
    console.log(name, info.name, JSON.stringify([
      info.testId, info.parentId, info.expectFailure, info.skip, info.todo,
      error?.name, error?.code, error?.failureType, error?.message, error?.cause?.message
    ]));
  });
}
result.on('test:summary', ({ counts, success }) => {
  summary = { counts, success };
});
result.on('end', () => {
  assert.equal(summary.success, false);
  assert.ok(summary.counts.failed > 0);
  console.log(JSON.stringify(summary));
});
result.resume();
