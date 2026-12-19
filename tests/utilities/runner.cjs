'use strict';
const test = require('node:test');
const { it, describe, before, after, beforeEach, afterEach, getTestContext } = test;
const assert = require('node:assert/strict');
const events = [];
before(() => events.push('before'));
after(() => {
  assert.deepEqual(events, ['before', 'before a', 'a', 'after a', 'before b', 'b', 'after b', 'suite done']);
});
describe('hooks', () => {
  beforeEach(ctx => events.push('before ' + ctx.name));
  afterEach(ctx => events.push('after ' + ctx.name));
  after(() => events.push('suite done'));
  it('a', async ctx => {
    ctx.plan(2);
    await Promise.resolve();
    ctx.assert.strictEqual(ctx, getTestContext());
    ctx.assert.strictEqual(ctx.fullName, 'hooks > a');
    events.push('a');
  });
  it('b', (ctx, done) => {
    setImmediate(() => { events.push('b'); done(); });
  });
  it.skip('not ready', () => assert.fail('not reached'));
});
test('subtests', async t => {
  await t.test('child', async child => {
    child.diagnostic('ran child');
    await new Promise(resolve => setTimeout(resolve, 2));
    child.assert.ok(!child.signal.aborted);
  });
  await t.test('next', ctx => ctx.assert.match(ctx.fullName, /subtests > next/));
});
test.todo('future');
test.expectFailure('known', () => { throw new Error('expected'); });
