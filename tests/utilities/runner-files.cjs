'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('node:test');
const cwd = fs.mkdtempSync(path.resolve('files-'));
const files = ['plain.cjs', 'suite.cjs', 'exit.cjs'];
async function check() {
  fs.writeFileSync(path.join(cwd, files[0]), "console.log('plain');");
  fs.writeFileSync(path.join(cwd, files[1]), `
    const { describe, it } = require('node:test');
    describe('outer', () => {
      it('alpha', t => t.diagnostic('detail'));
      it('beta', { skip: 'optional' }, () => {});
    });
  `);
  fs.writeFileSync(path.join(cwd, files[2]), 'process.exit(3);');
  const events = [];
  const stream = run({ cwd, files, concurrency: 1 });
  for await (const { type, data } of stream) {
    const { name, testId, parentId, testNumber, details, entryFile, nesting } = data;
    const file = entryFile && path.basename(entryFile);
    if (type === 'test:stdout') {
      assert.equal(file, files[0]);
      events.push([type, file, data.message]);
    } else if (name) {
      const error = details?.error;
      events.push([type, path.basename(name), file, nesting, testId, parentId, testNumber,
        details?.type, details?.passed, data.skip, error?.code, error?.failureType, error?.exitCode]);
    } else if (type === 'test:plan') events.push([type, file, nesting, data.count]);
    else if (type === 'test:summary') events.push([type, file, data.success, data.counts.topLevel]);
  }
  assert.equal(events.filter(e => e[0] === 'test:complete').length, 6);
  assert.equal(events.filter(e => e[0] === 'test:fail').length, 1);
  for (const entry of events) console.log(JSON.stringify(entry));
}
check().finally(() => fs.rmSync(cwd, { recursive: true, force: true }));
