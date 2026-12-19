'use strict';
const { run } = require('node:test');
const { basename } = require('node:path');
const { strictEqual } = require('node:assert/strict');
const stream = run({ files: [require.resolve('./fixtures/test-log.mjs')], isolation: 'none' });
let logs = 0;
let firstFinished = false;
stream.on('test:complete', ({ name }) => {
  if (name === 'first') firstFinished = true;
});
stream.on('test:log', data => {
  logs++;
  strictEqual('level' in data, false);
  if (data.name === 'second') strictEqual(firstFinished, false);
});
stream.on('data', ({ type, data }) => {
  if (!data.name) return;
  const { name, testId, parentId, nesting, line, column, file, testNumber, details, message } = data;
  console.log(JSON.stringify([type, name, testId, parentId, nesting, line, column,
    basename(file), testNumber, details?.passed, message, data.data]));
});
stream.on('end', () => strictEqual(logs, 4));
