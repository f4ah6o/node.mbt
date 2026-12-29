'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { run } = require('node:test');
const cwd = fs.mkdtempSync(path.resolve('abort-'));
const seen = path.join(cwd, 'executed');
const files = ['first.cjs', 'second.cjs', 'last.cjs'];
async function check(pre) {
  fs.writeFileSync(seen, '');
  const controller = new AbortController();
  if (pre) controller.abort();
  const { signal } = controller;
  const results = [];
  const stream = run({ cwd, files, concurrency: 1, signal });
  stream.on('test:log', () => controller.abort(new Error('done')));
  for await (const { type, data } of stream) {
    if (type === 'test:fail') {
      const { error } = data.details;
      assert.equal(error.failureType, 'testAborted');
      assert.equal(error, signal.reason);
      results.push([type, data.name, data.testNumber, error.name, error.message, error.code]);
    }
    if (type === 'test:plan') results.push([type, data.count]);
    if (type === 'test:summary') {
      assert.equal(data.counts.cancelled, files.length);
      assert.equal(data.success, false);
      results.push([type, data.counts.topLevel, data.counts.cancelled]);
    }
  }
  assert.equal(fs.readFileSync(seen, 'utf8'), pre ? '' : files[0]);
  console.log(JSON.stringify(results));
}
for (const name of files) {
  fs.writeFileSync(path.join(cwd, name), `
    require('node:fs').appendFileSync('executed', '${name}');
    require('node:test')('wait', async t => {
      t.log('ready');
      await new Promise(done => setTimeout(done, 1200));
    });
  `);
}
check(true).then(() => check(false)).finally(() => fs.rmSync(cwd, { recursive: true, force: true }));
