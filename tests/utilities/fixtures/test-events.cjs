'use strict';
const { describe, it, test } = require('node:test');
describe('group', () => {
  it('normal', t => {
    t.assert.strictEqual(t.name, 'normal');
    t.diagnostic('a diagnostic');
  });
  it.skip('future', () => { throw new Error('unreachable'); });
});
test('nested', async t => {
  await t.test('leaf', ctx => ctx.assert.match(ctx.fullName, /nested > leaf/));
});
test.expectFailure('anticipated', () => { throw new Error('known issue'); });
