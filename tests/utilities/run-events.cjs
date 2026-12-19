'use strict';
const { run } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const events = [];
const totals = [];
let started = false;
const result = run({
  files: [join(__dirname, 'fixtures', 'test-events.cjs')],
  isolation: process.argv[2] || 'none',
  setup(stream) {
    assert.equal(stream.readableObjectMode, true);
    started = true;
  }
});
assert.equal(started, false);
result.on('test:pass', info => {
  events.push([info.name, info.nesting, info.details.type, !!info.skip, !!info.expectFailure]);
});
result.on('test:fail', info => { throw info.details.error; });
result.on('test:summary', ({ counts, success, file }) => {
  if (file) return;
  totals.push([success, counts.tests, counts.suites, counts.passed, counts.skipped, counts.failed]);
});
result.on('end', () => {
  assert.equal(started, true);
  assert.equal(events.length, 6);
  assert.equal(totals.length, 1);
  console.log(JSON.stringify({ events, totals }));
});
result.resume();
