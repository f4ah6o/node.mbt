'use strict';
const assert = require('node:assert/strict');
const { run } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const cwd = fs.mkdtempSync(path.resolve('filter-'));
const source = path.join(cwd, 'sample.cjs');
async function check() {
  fs.writeFileSync(source, "require('node:test')('excluded', () => {});");
  for (const file of ['sample.cjs', source]) {
    const results = [];
    // A child with no matching tests produces a zero-sized plan. Its
    // successful script still occupies a slot in the parent's plan.
    for await (const { type, data } of run({ cwd, files: [file], testNamePatterns: /keep/ })) {
      if (data.entryFile) {
        assert.equal(data.entryFile, path.resolve(file));
        assert.equal(data.file, source);
      }
      if (data.name) {
        assert.equal(data.name, file);
        assert.equal(data.file, path.resolve(file));
      }
      if (type === 'test:plan') results.push(['plan', data.count]);
      if (type === 'test:summary') results.push(['summary', data.success, data.counts.topLevel]);
      if (type === 'test:pass') results.push(['pass', data.testNumber]);
    }
    assert.deepEqual(results, [['plan', 0], ['summary', true, 0], ['pass', 1],
      ['plan', 1], ['summary', true, 1]]);
    console.log(JSON.stringify(results));
  }
}
check().finally(() => fs.rmSync(cwd, { recursive: true, force: true }));
