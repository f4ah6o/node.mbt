'use strict';
const { test, describe, it } = require('node:test');
test('dynamic', async ctx => {
  const children = ['one', 'two', 'three', 'four'].map(child => ctx.test(child, () => {}));
  await Promise.all(children);
});
describe('declared', () => {
  for (const name of ['red', 'blue', 'green']) it(name, () => {});
});
test('root sibling', () => {});
