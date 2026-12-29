'use strict';

// A child must be able to request work from the parent *during* a test.
// Neither test can finish successfully if its events wait for child exit.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('node:test');
const cwd = fs.mkdtempSync(path.resolve('live-'));
const write = (name, data = '') => fs.writeFileSync(path.join(cwd, name), data);
const prelude = `
const fs = require('node:fs');
const { test } = require('node:test');
async function until(file) {
  const limit = Date.now() + 5000;
  while (!fs.existsSync(file)) {
    if (Date.now() > limit) throw new Error('Missing ' + file);
    await new Promise(done => setTimeout(done, 10));
  }
}
`;
async function check() {
  write('first.cjs', prelude + `
    test('reader', async () => {
      fs.writeFileSync('ready', '');
      await until('release');
    });
  `);
  write('second.cjs', prelude + `
    test('writer', async t => {
      await until('ready');
      t.log('request', { id: 42 });
      await until('response');
      throw new Error('requested failure');
    });
  `);
  const events = [];
  const files = ['first.cjs', 'second.cjs'];
  const stream = run({ cwd, files, concurrency: 2, isolation: 'process' });
  stream.on('test:log', data => {
    assert.equal(path.basename(data.entryFile), 'second.cjs');
    assert.equal(data.message, 'request');
    assert.equal(data.data.id, 42);
    events.push(data.message);
    write('response');
  });
  stream.on('test:complete', data => {
    if (!data.entryFile) return;
    events.push(['complete', data.name, data.testNumber, data.details.passed]);
    if (data.name === 'writer') write('release');
  });
  const summaries = [];
  for await (const { type, data } of stream) {
    if (type === 'test:pass' || type === 'test:fail') {
      if (data.name === 'writer') {
        assert.ok(data.details.error instanceof Error);
        assert.equal(data.details.error.code, 'ERR_TEST_FAILURE');
        assert.equal(data.details.error.failureType, 'testCodeFailure');
        assert.equal(data.details.error.cause.message, 'requested failure');
      }
      events.push([type, data.name, data.testNumber]);
    }
    if (type === 'test:summary') {
      const { passed, failed } = data.counts;
      summaries.push([data.file ? path.basename(data.file) : 'all', data.success, passed, failed]);
    }
  }
  assert.deepEqual(events, ['request', ['complete', 'writer', 1, false],
    ['complete', 'reader', 1, true], ['test:pass', 'reader', 1], ['test:fail', 'writer', 2]]);
  assert.deepEqual(summaries, [['first.cjs', true, 1, 0], ['second.cjs', false, 0, 1], ['all', false, 1, 1]]);
  console.log(JSON.stringify({ events, summaries }));
}
check().finally(() => fs.rmSync(cwd, { recursive: true, force: true }));
