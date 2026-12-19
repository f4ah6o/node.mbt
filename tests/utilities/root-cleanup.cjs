'use strict';
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const events = [];
let timer;
before(() => {
  events.push('before');
  timer = setTimeout(() => events.push('expired'), 250);
});
after(() => {
  clearTimeout(timer);
  events.push('after');
  assert.deepEqual(events, ['before', 'first', 'second', 'after']);
});
test('first', () => events.push('first')).then(() =>
  test('second', () => events.push('second'))
);
