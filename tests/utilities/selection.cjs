'use strict';
const { before, after, beforeEach, afterEach, test, suite } = require('node:test');
const assert = require('node:assert/strict');
const log = [];
before(() => log.push('init'));
beforeEach(t => log.push('before ' + t.name));
afterEach(t => log.push('after ' + t.name));
suite('group', async () => {
  log.push('register');
  await Promise.resolve();
  test.only('selected', () => log.push('selected'));
  test('sibling', () => assert.fail('sibling ran'));
});
test.only('top level', () => log.push('top level'));
test('other', () => assert.fail('other ran'));
test('excluded', { only: false }, () => assert.fail('excluded ran'));
after(() => {
  assert.deepEqual(log, [
    'init', 'register', 'before selected', 'selected', 'after selected',
    'before top level', 'top level', 'after top level'
  ]);
});
