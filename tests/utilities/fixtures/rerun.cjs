'use strict';
const { test, describe } = require('node:test');

function addCase(index) {
  test('shared ' + index, { todo: index === 1 }, t => {
    console.log('body', index, t.attempt);
    if (index === 1 && t.attempt < 2) throw 'retry';
  });
}

for (let index = 0; index < 4; index++) addCase(index);
describe('group', () => {
  test('parent', async t => {
    console.log('parent', t.attempt);
    await t.test('nested', child => console.log('nested', child.attempt));
  });
});
