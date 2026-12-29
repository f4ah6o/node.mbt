'use strict';
const { test, describe } = require('node:test');
const { join } = require('node:path');

describe('snapshot suite', () => {
  test('escaped', t => {
    t.assert.snapshot({ sample: '`literal ${example}\\\nline', values: [1, null, true] });
    t.assert.snapshot(3, { serializers: [x => x * 2, String] });
  });
  test('file', t => {
    t.assert.fileSnapshot({ language: '日本語' }, join(__dirname, 'value.snap'));
  });
});

const marker = process.argv[2] === 'multiline' ? '\n' : '\t';
test('more \r"' + marker + '`$' + '{name}\\keys', t => {
  t.assert.snapshot({ lines: 'first\nsecond', path: 'a\\b' });
  t.assert.fileSnapshot('nested', join(__dirname, 'nested', 'more', 'raw.snap'),
                        { serializers: [value => value + '!\n'] });
});
