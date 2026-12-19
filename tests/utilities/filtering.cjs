'use strict';
const { suite, test } = require('node:test');
const assert = require('node:assert/strict');
suite('nested', async () => {
  await new Promise(resolve => setImmediate(resolve));
  suite('ignored', async () => {
    await Promise.resolve();
    test('unmatched', () => assert.fail('unmatched test ran'));
  });
  suite('group', () => {
    test('included', () => console.log('selected by path'));
    test('omitted', () => assert.fail('skipped by name'));
  });
});
suite('other', () => test('solo', () => console.log('selected by name')));
test('excluded', () => assert.fail('excluded test ran'));
